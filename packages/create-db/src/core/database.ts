import { randomUUID } from "crypto";
import { version } from "../../package.json";
import type { ApiResponse, CreateDatabaseResult } from "../types.js";
import { sendAnalytics } from "../utils/analytics.js";
import { MAX_TTL_MS } from "../utils/ttl.js";
import { buildClaimUrl, isClaimWorkerUrl } from "./claim-url.js";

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

export async function createDatabaseCore(
  region: string,
  createDbWorkerUrl: string,
  claimDbWorkerUrl: string,
  userAgent?: string,
  cliRunId?: string,
  source?: "programmatic" | "cli",
  ttlMs?: number,
  createdEventProperties?: Record<string, unknown>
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

  const resp = await fetch(`${createDbWorkerUrl}/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (resp.status === 429) {
    void sendAnalytics(
      "create_db:database_creation_failed",
      { region, "error-type": "rate_limit", "status-code": 429 },
      runId,
      createDbWorkerUrl
    );

    // Try to parse the rate limit response from the server
    try {
      const errorData = await resp.json();
      if (errorData.error === "RATE_LIMIT_EXCEEDED" && errorData.rateLimitInfo) {
        return {
          success: false,
          error: "RATE_LIMIT_EXCEEDED",
          message: errorData.message,
          rateLimitInfo: errorData.rateLimitInfo,
          status: 429,
        };
      }
    } catch {
      // If parsing fails, fall through to generic message
    }

    return {
      success: false,
      error: "rate_limit_exceeded",
      message:
        "We're experiencing a high volume of requests. Please try again later.",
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
      { region, "error-type": "invalid_json", "status-code": resp.status },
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

  if (result.error) {
    void sendAnalytics(
      "create_db:database_creation_failed",
      {
        region,
        "error-type": "api_error",
        "error-message": result.error.message,
      },
      runId,
      createDbWorkerUrl
    );
    return {
      success: false,
      error: "api_error",
      message: result.error.message || "Unknown error",
      details: result.error,
      status: result.error.status ?? resp.status,
    };
  }

  const database = result.data?.database ?? result.databases?.[0];
  const projectId = result.data?.id ?? result.id ?? "";

  const connection = database?.connections?.find(
    (c) =>
      Boolean(c.endpoints?.direct?.connectionString) ||
      Boolean(c.endpoints?.pooled?.connectionString),
  );
  const connectionString =
    connection?.endpoints?.direct?.connectionString
    ?? connection?.endpoints?.pooled?.connectionString
    ?? null;

  const claimUrl = buildClaimUrl(claimDbWorkerUrl, {
    projectId,
    utmSource: userAgent || getCommandName(),
  });

  const ttlMsToUse =
    typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0
      ? Math.floor(ttlMs)
      : MAX_TTL_MS;
  const expiryDate = new Date(Date.now() + ttlMsToUse);

  // `project-id` matches the claim events (`create_db:claim_viewed`,
  // `create_db:claim_successful`), so a database can be joined to its claim.
  // Never add the connection string or the claim URL here.
  void sendAnalytics(
    "create_db:database_created",
    {
      ...createdEventProperties,
      region,
      utm_source: getCommandName(),
      "project-id": projectId,
      "claim-message-variant": "final",
      "cli-version": version,
      platform: process.platform,
    },
    runId,
    createDbWorkerUrl
  );

  return {
    success: true,
    connectionString,
    claimUrl,
    deletionDate: expiryDate.toISOString(),
    region: database?.region?.id || region,
    name: database?.name ?? name,
    projectId,
    userAgent,
  };
}
