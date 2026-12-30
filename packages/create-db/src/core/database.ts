import { randomUUID } from "crypto";
import { version } from "../../package.json";
import { noAnswerError } from "../cli/errors.js";
import type {
  AgentOffer,
  ApiResponse,
  Connection,
  CreateDatabaseResult,
} from "../types.js";
import { flushAnalytics, isTelemetryEnabled, sendAnalytics } from "../utils/analytics.js";
import { parseDeletionDate, toDeletionDate } from "../utils/deletion-time.js";
import { MAX_TTL_MS } from "../utils/ttl.js";
import { agentName } from "../utils/agent-env.js";
import { agentQuestionVariant } from "../utils/agent-question-variant.js";
import { isProjectId } from "../utils/project-id.js";
import { buildClaimUrl, isClaimWorkerUrl } from "./claim-url.js";
import type { CreateKey } from "./create-key.js";
import {
  isKeyUsedUp,
  isLostAnswer,
  sendCreateRequest,
  UnknownResultError,
} from "./create-request.js";
import { waitUntilReady, type WaitResult } from "./readiness.js";

/** What happens between the create request's answer and the returned result. */
export interface CreateDatabaseOptions {
  /**
   * Wait until the new database accepts a connection before returning.
   * Without it the result is returned as soon as the create service answers.
   */
  wait?: boolean;
  /** The longest the wait may take, in milliseconds. */
  waitCapMs?: number;
  /**
   * Stops the wait at once. The result is returned as usual, with `false` in
   * `ready` or `pooledReady` for a connection string that had not answered.
   * It never cancels the create request: a database that was created is
   * always returned.
   */
  signal?: AbortSignal;
  /** Called once when the wait starts, for a progress message. */
  onWaitStart?: (isFromEarlierRun: boolean) => void;
  /** Called once with how the wait ended, for a warning. */
  onWaitEnd?: (wait: WaitResult) => void;
  /**
   * Called when the service has something for an agent to offer its user. Left
   * out by a run that can't show the question.
   */
  onAgentOffer?: (offer: AgentOffer) => void;
  /**
   * Sent as `Idempotency-Key`, so the create request can be repeated when its
   * answer is lost. Only for a service that knows such keys. See
   * {@link sendCreateRequest}.
   */
  key?: CreateKey;
  /** For tests. */
  waitUntilReady?: typeof waitUntilReady;
}

/** The `error` of a create whose saved key can't get its database any more. */
export const SAVED_KEY_USED_UP = "saved_key_used_up";

export function getCommandName(): string {
  const executable = process.argv[1] || "create-db";
  if (executable.includes("create-pg")) return "create-pg";
  if (executable.includes("create-postgres")) return "create-postgres";
  return "create-db";
}

/** Freebuff's signed click id: at most 512 characters. */
const FREEBUFF_CLICK_ID_PATTERN = /^bfc_[A-Za-z0-9._-]{1,508}$/;

/**
 * The Freebuff ad click id that Freebuff sets in `PRISMA_FREEBUFF_BFCID` when
 * it runs this command from an ad. It is sent with the create request, in the
 * request body only, so that a claim of this database can be credited to the
 * ad. It is never printed, logged or put in a URL. A malformed value is
 * ignored.
 */
export function readFreebuffClickId(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const value = env.PRISMA_FREEBUFF_BFCID;
  return value && FREEBUFF_CLICK_ID_PATTERN.test(value) ? value : undefined;
}

function serviceMessage(body: unknown, fallback: string): string {
  if (!body || typeof body !== "object") return fallback;
  const error = "error" in body ? body.error : undefined;
  const nested =
    error && typeof error === "object" && "message" in error
      ? error.message
      : undefined;
  if (typeof nested === "string" && nested.trim()) return nested;
  if ("message" in body && typeof body.message === "string" && body.message.trim()) {
    return body.message;
  }
  return fallback;
}

function selectConnectionString(connections: Connection[], isCli: boolean): string | null {
  if (isCli) {
    for (const kind of ["direct", "pooled"] as const) {
      for (const connection of connections) {
        const value = connection?.endpoints?.[kind]?.connectionString;
        if (typeof value === "string" && value.trim()) return value;
      }
    }
    return null;
  }

  // Preserve create()'s first matching connection and nullish fallback.
  const connection = connections.find(
    (c) => c.endpoints?.direct?.connectionString || c.endpoints?.pooled?.connectionString
  );
  return connection?.endpoints?.direct?.connectionString
    ?? connection?.endpoints?.pooled?.connectionString
    ?? null;
}

/**
 * The pooled endpoint's connection string, returned next to a direct one. It
 * is taken from the response as is and never built from the direct host.
 * Without a direct endpoint, `connectionString` is already the pooled one.
 * The same holds when `create()` took a pooled string because the service
 * listed a connection with only a pooled endpoint first: the field is left
 * out, so it is never set next to a `connectionString` that is itself pooled.
 */
function selectPooledConnectionString(
  connections: Connection[],
  connectionString: string | null
): string | undefined {
  if (typeof connectionString !== "string" || !connectionString.trim()) return undefined;
  const isDirect = connections.some(
    (connection) => connection?.endpoints?.direct?.connectionString === connectionString
  );
  if (!isDirect) return undefined;
  for (const connection of connections) {
    const value = connection?.endpoints?.pooled?.connectionString;
    if (typeof value === "string" && value.trim() && value !== connectionString) return value;
  }
  return undefined;
}

export async function createDatabaseCore(
  region: string,
  createDbWorkerUrl: string,
  claimDbWorkerUrl: string,
  userAgent?: string,
  cliRunId?: string,
  source?: "programmatic" | "cli",
  ttlMs?: number,
  createdEventProperties?: Record<string, unknown>,
  options: CreateDatabaseOptions = {}
): Promise<CreateDatabaseResult> {
  // A malformed claim URL must fail before the irreversible create request.
  if (!isClaimWorkerUrl(claimDbWorkerUrl)) {
    return {
      success: false,
      error: "invalid_claim_url",
      message:
        "Set CLAIM_DB_WORKER_URL to an HTTP or HTTPS URL without credentials, a query or a fragment.",
    };
  }

  const name = new Date().toISOString();
  const runId = cliRunId ?? randomUUID();

  const payload: Record<string, unknown> = {
    region,
    name,
    utm_source: getCommandName(),
    userAgent,
    source: source || "cli",
  };

  if (typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0) {
    payload.ttlMs = Math.floor(ttlMs);
  }

  const freebuffClickId = readFreebuffClickId();
  if (freebuffClickId) {
    payload.freebuffClickId = freebuffClickId;
  }

  const { key } = options;
  const isSavedKey = key?.source === "saved";

  // The public create() API keeps its existing body-based error handling.
  const isCli = source !== "programmatic";

  const createStartedAt = performance.now();
  /**
   * How long the create request has taken and, for the CLI, how long the
   * command has run, in whole milliseconds. `performance.now()` counts from the
   * start of the process, which says nothing about create() in a long-running
   * app, so the total is left out there.
   */
  const durations = () => {
    const now = performance.now();
    return {
      "create-duration-ms": Math.round(now - createStartedAt),
      ...(isCli ? { "total-duration-ms": Math.round(now) } : {}),
    };
  };

  const { response: resp, repeats } = await sendCreateRequest(
    `${createDbWorkerUrl}/create`,
    JSON.stringify(payload),
    key ? { key: key.value, isUsedKey: key.source !== "new" } : {}
  ).catch(async (error: unknown) => {
    if (!isCli || !isLostAnswer(error)) throw error;
    const status = error instanceof UnknownResultError ? error.status : undefined;
    void sendAnalytics(
      "create_db:database_creation_failed",
      {
        region,
        "error-type": "result_unknown",
        ...(status === undefined ? {} : { "status-code": status }),
        ...durations(),
      },
      runId,
      createDbWorkerUrl
    );
    // The error ends the command.
    await flushAnalytics();
    throw noAnswerError(error, status, key);
  });

  // Not a failure to report: the command creates a new database instead.
  if (isSavedKey && (await isKeyUsedUp(resp))) {
    return {
      success: false,
      error: SAVED_KEY_USED_UP,
      message: "The database of the earlier run is not available any more.",
      status: resp.status,
    };
  }

  if (resp.status === 429) {
    void sendAnalytics(
      "create_db:database_creation_failed",
      {
        region,
        "error-type": "rate_limit",
        "status-code": 429,
        ...durations(),
      },
      runId,
      createDbWorkerUrl
    );

    const fallback =
      "We're experiencing a high volume of requests. Please try again later.";
    const body = await resp.json().catch(() => null);
    if (isCli) {
      // Both worker error codes can carry the same retry information.
      const info = body?.rateLimitInfo;
      return {
        success: false,
        error: "rate_limited",
        message: serviceMessage(body, fallback),
        ...(Number.isFinite(info?.retryAfterMs) && info.retryAfterMs > 0
          ? { rateLimitInfo: info }
          : {}),
        status: resp.status,
      };
    }

    if (body?.error === "RATE_LIMIT_EXCEEDED" && body.rateLimitInfo) {
      return {
        success: false,
        error: "RATE_LIMIT_EXCEEDED",
        message: body.message,
        rateLimitInfo: body.rateLimitInfo,
        status: 429,
      };
    }

    return {
      success: false,
      error: "rate_limit_exceeded",
      message: fallback,
      status: 429,
    };
  }

  let result: ApiResponse;
  let raw = "";
  try {
    raw = await resp.text();
    result = JSON.parse(raw) as ApiResponse;
  } catch {
    void sendAnalytics(
      "create_db:database_creation_failed",
      {
        region,
        "error-type": "invalid_json",
        "status-code": resp.status,
        ...durations(),
      },
      runId,
      createDbWorkerUrl
    );
    return {
      success: false,
      error: "invalid_json",
      message: "Unexpected response from create service.",
      raw,
      status: resp.status,
    };
  }

  const projectId = result?.data?.id ?? result?.id ?? "";
  // A failed HTTP request can still carry a success-shaped body. Reject it
  // before producing credentials, a claim link or a database_created event.
  const invalidResponse =
    isCli && (!resp.ok || typeof projectId !== "string" || !projectId.trim());
  if (invalidResponse || result.error) {
    const error = result?.error;
    const message = isCli
      ? serviceMessage(result, `Unexpected response from create service (HTTP ${resp.status}).`)
      : error?.message || "Unknown error";
    void sendAnalytics(
      "create_db:database_creation_failed",
      {
        region,
        "error-type": "api_error",
        "error-message": error?.message,
        ...durations(),
      },
      runId,
      createDbWorkerUrl
    );
    return {
      success: false,
      error: "api_error",
      message,
      details: error,
      status: isCli ? resp.status : error?.status ?? resp.status,
    };
  }

  const database = result.data?.database ?? result.databases?.[0];

  const connectionString = selectConnectionString(database?.connections ?? [], isCli);
  const pooledConnectionString = selectPooledConnectionString(
    database?.connections ?? [],
    connectionString
  );

  const claimUrl = buildClaimUrl(claimDbWorkerUrl, {
    projectId,
    utmSource: userAgent || getCommandName(),
  });

  // The question has a command for an agent to run, which needs the connection
  // string. The id goes into that command, so it has to be a plain one.
  const offer =
    options.onAgentOffer &&
    connectionString &&
    isProjectId(projectId) &&
    (result.agentOffer === "email" || result.agentOffer === "link")
      ? result.agentOffer
      : undefined;
  if (offer) options.onAgentOffer?.(offer);

  const ttlMsToUse =
    typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0
      ? Math.floor(ttlMs)
      : MAX_TTL_MS;
  // The service schedules the deletion and returns that time: use it as is,
  // without comparing it to this machine's clock. A service that sends none
  // (or something that is not a time) leaves this machine's own estimate.
  const deletionDate = toDeletionDate(
    parseDeletionDate(result.deletionDate) ?? Date.now() + ttlMsToUse
  );

  // The service also says `reused` when this run made the database and lost the
  // answer. The project then has the name that this run asked for.
  const isFromEarlierRun =
    result.reused === true &&
    key !== undefined &&
    key.source !== "new" &&
    result.data?.name !== name;

  // Once per database. After an earlier run it is sent only when the record says
  // that the run did not get to it. An explicit key has no record to say so.
  const isEventDue = !isFromEarlierRun || (isSavedKey && !key.createdEventSent);
  // Marked before the event leaves, so it is sent at most once: a run killed in
  // between loses it. When it can't be marked, the next run that finds the key
  // sends it. After a run that succeeds there is none, and the event is lost.
  if (isEventDue && isTelemetryEnabled() && (key?.markCreatedEventSent() ?? true)) {
    // `project-id` matches the claim events (`create_db:claim_viewed`,
    // `create_db:claim_successful`), so a database can be joined to its claim.
    // Never add the connection string, the claim URL or the key here.
    void sendAnalytics(
      "create_db:database_created",
      {
        ...createdEventProperties,
        region,
        utm_source: getCommandName(),
        "project-id": projectId,
        "claim-message-variant": "final",
        // Which `finalStep` a `--json` run without an offer printed; other output has none.
        "agent-question-variant": agentQuestionVariant(projectId),
        // Which question this run printed, when the service made an offer.
        "agent-signup-variant": offer ?? "off",
        agent: agentName(),
        "cli-version": version,
        platform: process.platform,
        // Only when the first answer was lost or not final.
        ...(repeats > 0 ? { "create-request-repeats": repeats } : {}),
        ...durations(),
      },
      runId,
      createDbWorkerUrl
    );
  }

  // The create service answers before the database accepts connections, so a
  // client that connects at once can be turned away for a few seconds. The
  // wait can never fail the create: the database exists either way.
  let wait: WaitResult | undefined;
  if (options.wait && typeof connectionString === "string" && connectionString.trim()) {
    options.onWaitStart?.(isFromEarlierRun);
    try {
      wait = await (options.waitUntilReady ?? waitUntilReady)(
        connectionString,
        pooledConnectionString,
        {
          ...(options.waitCapMs === undefined ? {} : { capMs: options.waitCapMs }),
          ...(options.signal ? { signal: options.signal } : {}),
        }
      );
    } catch {
      wait = undefined;
    }
    if (wait) {
      const perString = (name: "direct" | "pooled", target: WaitResult["direct"]) => ({
        [`${name}-wait-outcome`]: target.outcome,
        [`${name}-wait-ms`]: target.ms,
        [`${name}-wait-attempts`]: target.attempts,
        ...(target.lastFailure ? { [`${name}-wait-last-failure`]: target.lastFailure } : {}),
      });
      // Outcomes, counts, times and error codes only. Never add a connection
      // string, a host or a server message here.
      void sendAnalytics(
        "create_db:database_wait_finished",
        {
          region,
          "project-id": projectId,
          "cli-version": version,
          "wait-ms": wait.waitMs,
          "wait-cap-ms": wait.capMs,
          // "ready" only when every connection string answered.
          "wait-outcome":
            wait.direct.outcome === "ready" && wait.pooled
              ? wait.pooled.outcome
              : wait.direct.outcome,
          ...perString("direct", wait.direct),
          ...(wait.pooled ? perString("pooled", wait.pooled) : {}),
        },
        runId,
        createDbWorkerUrl
      );
      options.onWaitEnd?.(wait);
    }
  }
  // A check that could not be made says nothing, so its field is left out.
  // A wait that was stopped is like one that reached its limit: the
  // connection string had not answered, so its field is `false`.
  const readiness = (outcome: string | undefined) =>
    outcome === undefined || outcome === "unsupported" ? undefined : outcome === "ready";
  const ready = readiness(wait?.direct.outcome);
  const pooledReady = readiness(wait?.pooled?.outcome);

  return {
    success: true,
    connectionString,
    ...(pooledConnectionString ? { pooledConnectionString } : {}),
    ...(ready === undefined ? {} : { ready }),
    ...(pooledReady === undefined ? {} : { pooledReady }),
    claimUrl,
    deletionDate,
    region: database?.region?.id || region,
    name: database?.name ?? name,
    projectId,
    ...(isFromEarlierRun ? { reused: true as const } : {}),
    userAgent,
  };
}
