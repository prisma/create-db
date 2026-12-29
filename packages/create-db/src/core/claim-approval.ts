import { isClaimWorkerUrl } from "./claim-url.js";

/**
 * `create-db claim --wait`: asks the claim service to let the person decide in
 * the browser, and reads back the decision. The service answers with a status
 * and nothing else: no account, no workspace, no token. The token that reads
 * the status stays in this process and is never printed.
 */

const RESULTS = ["kept", "cancelled", "already_claimed", "deleted", "gone", "expired", "uncertain"] as const;
export type ApprovalResult = (typeof RESULTS)[number];

export type ApprovalRequest = {
  opened: true;
  requestId: string;
  approvalUrl: string;
  /** Also shown on the page, so the person can compare the two. */
  code: string;
  pollToken: string;
  expiresAt: string;
  pollIntervalMs: number;
};

export type ApprovalOpening =
  | ApprovalRequest
  /** The database can no longer be claimed. */
  | { opened: false; result: ApprovalResult }
  /** The service doesn't offer this, or can't right now: use the claim link. */
  | { opened: false; result?: undefined };

const REQUEST_TIMEOUT_MS = 5_000;

function endpoint(claimWorkerUrl: string, path = ""): string {
  return `${claimWorkerUrl.replace(/\/+$/, "")}/api/claim-requests${path}`;
}

function parseResult(value: unknown): ApprovalResult | undefined {
  return RESULTS.find((result) => result === value);
}

/** Only a page of the claim service itself may be opened in the browser. */
function isApprovalUrl(value: unknown, claimWorkerUrl: string, id: unknown): value is string {
  return (
    typeof id === "string" &&
    /^[a-f0-9]{32}$/.test(id) &&
    value === `${new URL(claimWorkerUrl).origin}/keep/${id}`
  );
}

/** Opens a request. Never throws: any failure means "use the claim link". */
export async function openApproval(
  claimWorkerUrl: string,
  projectId: string,
  client: string,
  fetchImpl: typeof fetch = fetch
): Promise<ApprovalOpening> {
  if (!isClaimWorkerUrl(claimWorkerUrl)) return { opened: false };
  try {
    const response = await fetchImpl(endpoint(claimWorkerUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ projectID: projectId, client }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = (await response.json()) as Record<string, unknown>;
    if (response.status === 409) {
      return { opened: false, result: parseResult(body.status) };
    }
    if (
      response.status !== 201 ||
      !isApprovalUrl(body.approvalUrl, claimWorkerUrl, body.requestId) ||
      typeof body.code !== "string" ||
      !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(body.code) ||
      typeof body.pollToken !== "string" ||
      typeof body.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(body.expiresAt))
    ) {
      return { opened: false };
    }
    return {
      opened: true,
      requestId: body.requestId as string,
      approvalUrl: body.approvalUrl,
      code: body.code,
      pollToken: body.pollToken,
      expiresAt: body.expiresAt,
      pollIntervalMs: Math.min(Math.max(Number(body.pollIntervalMs) || 3_000, 100), 30_000),
    };
  } catch {
    return { opened: false };
  }
}

export interface AwaitApprovalOptions {
  /** Stops the wait. The request stays open, so the person can still finish. */
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** For tests. */
  now?: () => number;
}

/** Time after the end of the request in which the service still answers `waiting`. */
const GRACE_MS = 70_000;

/**
 * Asks for the decision until there is one. A failed check is repeated: the
 * person may still be signing in, and one lost answer changes nothing.
 * @returns The result, or undefined when the signal stopped the wait or the
 *   service gave no answer until the request had expired
 */
export async function awaitApproval(
  claimWorkerUrl: string,
  request: ApprovalRequest,
  { signal, fetchImpl = fetch, now = Date.now }: AwaitApprovalOptions = {}
): Promise<ApprovalResult | undefined> {
  // Counted on this machine's clock from now, so a wrong clock can't end the
  // wait early by itself. The service's own answer ends it normally.
  const end = now() + 10 * 60_000 + GRACE_MS;
  while (!signal?.aborted && now() < end) {
    await pause(request.pollIntervalMs, signal);
    if (signal?.aborted) return undefined;
    try {
      const response = await fetchImpl(endpoint(claimWorkerUrl, `/${request.requestId}`), {
        headers: { Authorization: `Bearer ${request.pollToken}`, Accept: "application/json" },
        signal: AbortSignal.any([
          AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ...(signal ? [signal] : []),
        ]),
      });
      // The request is unknown there, or the feature was turned off.
      if (response.status === 404) return undefined;
      if (response.status !== 200) continue;
      const result = parseResult(((await response.json()) as { status?: unknown }).status);
      if (result) return result;
    } catch {
      // Asked again after the next pause.
    }
  }
  return undefined;
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal?.addEventListener("abort", end, { once: true });
  });
}
