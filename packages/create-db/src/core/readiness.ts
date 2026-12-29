import { createHash, createHmac, pbkdf2, randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

/**
 * Why a connection attempt did not end in an answered query.
 * - `not_ready`: the server was reached and did not let the connection in or
 *   did not answer in time. A database that was just created does this for a
 *   few seconds, so the attempt is worth repeating.
 * - `unreachable`: no connection to the server at all (DNS, TCP or TLS). That
 *   says something about this machine's network, not about the database.
 * - `unsupported`: the check cannot be made, for example the connection
 *   string is not a Postgres one. Repeating it changes nothing.
 */
export type ProbeFailureReason = "not_ready" | "unreachable" | "unsupported";

/**
 * The result of one connection attempt. `code` is a short fixed word, a Node
 * error code or an SQLSTATE. It is never a server message or any part of the
 * connection string, so it can go into an event or a warning.
 */
export type ProbeResult =
  | { ok: true }
  | { ok: false; reason: ProbeFailureReason; code: string };

export interface ProbeOptions {
  /** How long the whole attempt may take. */
  timeoutMs: number;
  /** How long DNS, TCP and TLS together may take. Default 3 s. */
  connectTimeoutMs?: number;
  /** Extra TLS options, for tests. */
  tls?: tls.ConnectionOptions;
  /**
   * Ends the attempt at once and closes its connection. The result is then
   * "not_ready" with the code "aborted".
   */
  signal?: AbortSignal;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
/** A server sends a few hundred bytes before the query is answered. */
const MAX_BUFFERED_BYTES = 64 * 1024;
/** PostgreSQL's SSLRequest: length 8, code 80877103. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
/** Protocol version 3.0. */
const PROTOCOL_VERSION = Buffer.from([0, 3, 0, 0]);
/** An SCRAM iteration count above this is not a real server. */
const MAX_SCRAM_ITERATIONS = 1_000_000;

interface Target {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  useTls: boolean;
}

function parseTarget(connectionString: string): Target | null {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return null;
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;
  // An IPv6 host comes in brackets, which net.connect does not take.
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (!host) return null;
  try {
    const user = decodeURIComponent(url.username);
    return {
      host,
      port: url.port ? Number(url.port) : 5432,
      user,
      password: decodeURIComponent(url.password),
      database: decodeURIComponent(url.pathname.replace(/^\//, "")) || user,
      useTls: url.searchParams.get("sslmode") !== "disable",
    };
  } catch {
    return null;
  }
}

/** The `host:port` of a connection string, for a message. Never the user or password. */
export function connectionHost(connectionString: string): string | undefined {
  const target = parseTarget(connectionString);
  return target ? `${target.host}:${target.port}` : undefined;
}

function cstring(value: string): Buffer {
  return Buffer.concat([Buffer.from(value, "utf8"), Buffer.from([0])]);
}

/** A protocol message: an optional type byte, then the length, then the body. */
function message(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(type ? 5 : 4);
  if (type) head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, type ? 1 : 0);
  return Buffer.concat([head, body]);
}

/** The SQLSTATE of an ErrorResponse, if the server sent one. */
function sqlState(body: Buffer): string | undefined {
  let index = 0;
  while (index < body.length && body[index] !== 0) {
    const end = body.indexOf(0, index + 1);
    if (end === -1) return undefined;
    if (body[index] === 0x43) {
      const value = body.toString("latin1", index + 1, end);
      return /^[0-9A-Z]{5}$/.test(value) ? value : undefined;
    }
    index = end + 1;
  }
  return undefined;
}

function hmac(key: Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/**
 * Open one connection, log in and run `SELECT 1`, with Node's own modules and
 * no Postgres client. It speaks only as much of the protocol as that takes:
 * TLS unless the connection string says `sslmode=disable`, with the
 * certificate checked; password or SCRAM-SHA-256 login; one simple query.
 * MD5 login is left out on purpose: Prisma Postgres does not ask for it, and a
 * server that does is reported as "unsupported", which ends the wait at once.
 * The password is never sent over a connection that is not encrypted unless
 * the connection string asks for that.
 *
 * It always resolves, never rejects, and leaves no socket or timer behind.
 */
export function probeConnection(
  connectionString: string,
  options: ProbeOptions
): Promise<ProbeResult> {
  const target = parseTarget(connectionString);
  if (!target) {
    return Promise.resolve({ ok: false, reason: "unsupported", code: "not_postgres_url" });
  }
  if (options.signal?.aborted) {
    return Promise.resolve({ ok: false, reason: "not_ready", code: "aborted" });
  }

  return new Promise<ProbeResult>((resolve) => {
    const raw = net.connect({ host: target.host, port: target.port });
    let socket: net.Socket = raw;
    let settled = false;
    let connected = false;
    let queried = false;
    let buffered: Buffer = Buffer.alloc(0);
    let scram: { nonce: string; clientFirstBare: string; serverSignature?: string } | undefined;

    const fail = (reason: ProbeFailureReason, code: string) => settle({ ok: false, reason, code });
    const settle = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(connectTimer);
      options.signal?.removeEventListener("abort", onAbort);
      const close = () => {
        socket.destroy();
        raw.destroy();
      };
      if (result.ok && socket.writable) {
        // Say goodbye, so the server does not log a dropped connection.
        socket.write(message("X", Buffer.alloc(0)), close);
        // Never keep the process alive for it.
        socket.unref();
        raw.unref();
      } else {
        close();
      }
      resolve(result);
    };

    const timer = setTimeout(
      () => fail(connected ? "not_ready" : "unreachable", "timeout"),
      options.timeoutMs
    );
    const connectTimer = setTimeout(
      () => {
        if (!connected) fail("unreachable", "connect_timeout");
      },
      Math.min(options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS, options.timeoutMs)
    );

    const onAbort = () => fail("not_ready", "aborted");
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const onError = (error: NodeJS.ErrnoException) =>
      fail(connected ? "not_ready" : "unreachable", error.code || "socket_error");
    const onClose = () => fail(connected ? "not_ready" : "unreachable", "connection_closed");
    raw.on("error", onError);
    raw.on("close", onClose);

    const sendStartup = () => {
      connected = true;
      socket.on("data", onData);
      socket.write(
        message(
          "",
          Buffer.concat([
            PROTOCOL_VERSION,
            cstring("user"),
            cstring(target.user),
            cstring("database"),
            cstring(target.database),
            Buffer.from([0]),
          ])
        )
      );
    };

    const onAuthentication = (body: Buffer) => {
      if (body.length < 4) return fail("not_ready", "protocol_error");
      const code = body.readInt32BE(0);
      // 0: logged in. 12: the server's last SCRAM message.
      if (code === 0) return;
      if (code === 12) {
        const final = body.toString("utf8", 4);
        if (scram?.serverSignature && final !== `v=${scram.serverSignature}`) {
          return fail("not_ready", "scram_server_signature");
        }
        return;
      }
      if (code === 3) return void socket.write(message("p", cstring(target.password)));
      if (code === 10) {
        const mechanisms = body.toString("utf8", 4).split("\0").filter(Boolean);
        if (!mechanisms.includes("SCRAM-SHA-256")) return fail("unsupported", "auth_method");
        const nonce = randomBytes(18).toString("base64");
        scram = { nonce, clientFirstBare: `n=*,r=${nonce}` };
        const first = Buffer.from(`n,,${scram.clientFirstBare}`);
        const length = Buffer.alloc(4);
        length.writeInt32BE(first.length);
        return void socket.write(
          message("p", Buffer.concat([cstring("SCRAM-SHA-256"), length, first]))
        );
      }
      if (code === 11 && scram) {
        const state = scram;
        const serverFirst = body.toString("utf8", 4);
        const attributes = new Map(
          serverFirst.split(",").map((part) => [part[0], part.slice(2)] as const)
        );
        const serverNonce = attributes.get("r");
        const salt = attributes.get("s");
        const iterations = Number(attributes.get("i"));
        if (
          !serverNonce?.startsWith(state.nonce) ||
          !salt ||
          !Number.isInteger(iterations) ||
          iterations < 1 ||
          iterations > MAX_SCRAM_ITERATIONS
        ) {
          return fail("not_ready", "scram_challenge");
        }
        pbkdf2(
          target.password.normalize("NFKC"),
          Buffer.from(salt, "base64"),
          iterations,
          32,
          "sha256",
          (error, saltedPassword) => {
            if (settled) return;
            if (error) return fail("not_ready", "scram_challenge");
            const clientKey = hmac(saltedPassword, "Client Key");
            const storedKey = createHash("sha256").update(clientKey).digest();
            const withoutProof = `c=biws,r=${serverNonce}`;
            const authMessage = `${state.clientFirstBare},${serverFirst},${withoutProof}`;
            const signature = hmac(storedKey, authMessage);
            const proof = Buffer.from(clientKey.map((byte, i) => byte ^ signature[i]!));
            state.serverSignature = hmac(hmac(saltedPassword, "Server Key"), authMessage).toString(
              "base64"
            );
            socket.write(message("p", Buffer.from(`${withoutProof},p=${proof.toString("base64")}`)));
          }
        );
        return;
      }
      fail("unsupported", "auth_method");
    };

    const onMessage = (type: string, body: Buffer) => {
      if (type === "E") return fail("not_ready", sqlState(body) ?? "server_error");
      if (type === "R") return onAuthentication(body);
      if (type === "Z") {
        // ReadyForQuery: first after the login, then after the query's rows.
        if (queried) return settle({ ok: true });
        queried = true;
        socket.write(message("Q", cstring("SELECT 1")));
      }
      // ParameterStatus, BackendKeyData, notices and the query's rows need no answer.
    };

    const onData = (chunk: Buffer) => {
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      while (!settled && buffered.length >= 5) {
        const length = buffered.readInt32BE(1);
        if (length < 4 || length > MAX_BUFFERED_BYTES) return fail("not_ready", "protocol_error");
        if (buffered.length < length + 1) break;
        const type = String.fromCharCode(buffered[0]!);
        const body = buffered.subarray(5, length + 1);
        buffered = buffered.subarray(length + 1);
        onMessage(type, body);
      }
    };

    raw.once("connect", () => {
      if (!target.useTls) return sendStartup();
      raw.write(SSL_REQUEST);
      raw.once("data", (answer: Buffer) => {
        if (settled) return;
        // "S" and nothing more: bytes after it would not be encrypted.
        if (answer.length !== 1 || answer[0] !== 0x53) return fail("unreachable", "tls_refused");
        const secure = tls.connect({
          socket: raw,
          servername: net.isIP(target.host) ? undefined : target.host,
          ...options.tls,
        });
        socket = secure;
        secure.on("error", onError);
        secure.once("secureConnect", () => {
          if (!settled) sendStartup();
        });
      });
    });
  });
}

/**
 * How one connection string did in the wait. "interrupted": the caller
 * stopped the wait before this connection string had answered. "pending":
 * only for the pooled one, which had not answered yet when the wait ended
 * because the direct one had.
 */
export type WaitOutcome =
  | "ready"
  | "pending"
  | "timeout"
  | "unreachable"
  | "unsupported"
  | "interrupted";

export interface WaitTargetResult {
  outcome: WaitOutcome;
  /** Time from the start of the wait until this result, in whole milliseconds. */
  ms: number;
  attempts: number;
  /** The `code` of the last failed attempt. */
  lastFailure?: string;
}

export interface WaitResult {
  /** `connectionString`: the direct connection (the single string when there is no pooled one). */
  direct: WaitTargetResult;
  /** `pooledConnectionString`, when there is one. */
  pooled?: WaitTargetResult;
  /** How long the whole wait took, in whole milliseconds. */
  waitMs: number;
  /** The limit the wait ran under. */
  capMs: number;
}

export interface WaitOptions {
  /**
   * The longest the wait may take. Default {@link DEFAULT_WAIT_CAP_MS}; a
   * value above {@link MAX_WAIT_CAP_MS} is treated as that.
   */
  capMs?: number;
  /**
   * Stops the wait at once. Open connections are closed, and a connection
   * string that had not answered by then gets the outcome "interrupted".
   */
  signal?: AbortSignal;
  /** For tests: one connection attempt. It should end when the signal aborts. */
  probe?: (
    connectionString: string,
    timeoutMs: number,
    signal?: AbortSignal
  ) => Promise<ProbeResult>;
  /** For tests. It should end when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** For tests: a clock in milliseconds. */
  now?: () => number;
}

/**
 * The longest create-db waits for a new database. In 8 creates on 2026-12-23
 * the direct connection answered at most 3.4 s after the command returned and
 * the pooled one at most 16.7 s, so 30 s leaves room for a slow day.
 */
export const DEFAULT_WAIT_CAP_MS = 30_000;
/**
 * The longest wait that can be asked for: 5 minutes. A larger limit, for
 * example from a mistyped `CREATE_DB_WAIT_MS`, would hold the command for
 * hours on a database that never answers.
 */
export const MAX_WAIT_CAP_MS = 300_000;
/**
 * How long the pooled connection may still take once the direct one has
 * answered. In 19 creates on 2026-12-29 the pooled one answered within 1 s of
 * the direct one in 14 and about 14 to 16 s after it in the other 5, so a
 * longer wait would only slow the command down.
 */
export const POOLED_GRACE_MS = 1_000;
/** One attempt: a new database can hold a connection open for seconds before it answers. */
const ATTEMPT_TIMEOUT_MS = 5_000;
const FIRST_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 1_000;
/** Attempts in a row that reach no server before the wait gives up early. */
const UNREACHABLE_LIMIT = 2;

/** Sleep that ends early, and clears its timer, when the signal aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal?.addEventListener("abort", end, { once: true });
  });
}

async function waitForOne(
  connectionString: string,
  startedAt: number,
  capMs: number,
  options: Required<Pick<WaitOptions, "probe" | "sleep" | "now">> & {
    signal?: AbortSignal;
    /** Resolves when the signal aborts, so a step that ignores the signal cannot hold the wait. */
    stopped?: Promise<void>;
  }
): Promise<WaitTargetResult> {
  const { probe, sleep, now, signal, stopped } = options;
  const orStopped = <T>(step: Promise<T>): Promise<T | void> =>
    stopped ? Promise.race([step, stopped]) : step;
  const remaining = () => startedAt + capMs - now();
  let attempts = 0;
  let unreachable = 0;
  let delay = FIRST_RETRY_DELAY_MS;
  let lastFailure: string | undefined;
  const done = (outcome: WaitOutcome): WaitTargetResult => ({
    outcome,
    ms: Math.round(now() - startedAt),
    attempts,
    ...(lastFailure ? { lastFailure } : {}),
  });

  for (;;) {
    if (signal?.aborted) return done("interrupted");
    const left = remaining();
    if (left <= 0) return done("timeout");
    attempts += 1;
    let result: ProbeResult | void;
    try {
      const timeoutMs = Math.min(ATTEMPT_TIMEOUT_MS, left);
      result = await orStopped(
        signal ? probe(connectionString, timeoutMs, signal) : probe(connectionString, timeoutMs)
      );
    } catch {
      result = { ok: false, reason: "not_ready", code: "probe_error" };
    }
    if (result?.ok) return done("ready");
    // The attempt that was cut off is not a failure of the database.
    if (!result || signal?.aborted) return done("interrupted");
    lastFailure = result.code;
    if (result.reason === "unsupported") return done("unsupported");
    unreachable = result.reason === "unreachable" ? unreachable + 1 : 0;
    if (unreachable >= UNREACHABLE_LIMIT) return done("unreachable");

    const wait = Math.min(delay, remaining());
    if (wait <= 0) return done("timeout");
    await orStopped(signal ? sleep(wait, signal) : sleep(wait));
    delay = Math.min(delay * 2, MAX_RETRY_DELAY_MS);
  }
}

/**
 * Wait until a new database accepts a connection and answers a query, on each
 * connection string create-db returns. Both are tried at the same time under
 * one limit. Once the direct one has answered, the pooled one gets
 * {@link POOLED_GRACE_MS} more and is then reported as "pending". It never
 * throws: when the limit is reached, the database cannot be reached from this
 * machine, or `signal` stops the wait, the result says so and the caller
 * returns what it has.
 */
export async function waitUntilReady(
  connectionString: string,
  pooledConnectionString: string | undefined,
  options: WaitOptions = {}
): Promise<WaitResult> {
  const now = options.now ?? (() => performance.now());
  const resolved = {
    probe:
      options.probe ??
      ((target: string, timeoutMs: number, signal?: AbortSignal) =>
        probeConnection(target, { timeoutMs, signal })),
    sleep: options.sleep ?? pause,
    now,
  };
  const capMs = Math.min(options.capMs ?? DEFAULT_WAIT_CAP_MS, MAX_WAIT_CAP_MS);
  const { signal } = options;
  // Ends the attempts on the pooled connection string alone.
  const stopPooled = new AbortController();
  let onAbort: (() => void) | undefined;
  const stopped = signal
    ? new Promise<void>((resolve) => {
        onAbort = () => {
          stopPooled.abort();
          resolve();
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;
  const each = { ...resolved, signal, stopped };
  const startedAt = now();
  const directWait = waitForOne(connectionString, startedAt, capMs, each);
  const pooledWait = pooledConnectionString
    ? waitForOne(pooledConnectionString, startedAt, capMs, {
        ...resolved,
        signal: stopPooled.signal,
        stopped: new Promise<void>((resolve) => {
          if (stopPooled.signal.aborted) resolve();
          else stopPooled.signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      })
    : undefined;
  const direct = await directWait;
  let gaveUp = false;
  if (pooledWait && direct.outcome === "ready") {
    const grace = new AbortController();
    await Promise.race([pooledWait, pause(POOLED_GRACE_MS, grace.signal)]);
    grace.abort();
    gaveUp = !stopPooled.signal.aborted;
    stopPooled.abort();
  }
  const pooled = await pooledWait;
  if (gaveUp && pooled?.outcome === "interrupted") pooled.outcome = "pending";
  // A signal that outlives this wait must not keep a listener for it.
  if (onAbort) signal?.removeEventListener("abort", onAbort);
  return {
    direct,
    ...(pooled ? { pooled } : {}),
    waitMs: Math.round(now() - startedAt),
    capMs,
  };
}
