import { getCloudflareContext } from "@opennextjs/cloudflare";
import { readProjectStatus } from "@/lib/project-status";
import type { ApprovalResult } from "./names";

/**
 * An agent's request to keep a database (DR-10022). The agent opens one, the
 * person answers it on `/keep/<id>`, and the agent reads back a status and
 * nothing else. The create-db worker holds the requests; see `ClaimRequest`
 * there. See `AGENT_CLAIM.md` for the whole flow.
 */

export type ClaimRequestStatus = ApprovalResult | "waiting" | "expired";

export type ClaimRequestView = {
  projectID: string;
  code: string;
  client: string;
  expiresAt: number;
  status: ClaimRequestStatus;
  /**
   * Whether an attempt to move the database ended without a clear answer, and
   * if so, whether it can still move it (`open`) or no longer (`past`).
   */
  attempt: "none" | "open" | "past";
  /** The hash of the browser the request belongs to, once one has opened it. */
  browser: string | null;
};

/** How long the person has to answer. */
export const REQUEST_LIFETIME_MS = 10 * 60 * 1000;

/** How often the CLI asks for the status. */
export const POLL_INTERVAL_MS = 3000;

/** The create-db worker, as these calls reach it through the service binding. */
type CreateDbWorker = {
  openClaimRequest(
    id: string,
    request: {
      projectID: string;
      code: string;
      pollTokenHash: string;
      client: string;
      expiresAt: number;
    }
  ): Promise<boolean>;
  readClaimRequest(id: string): Promise<ClaimRequestView | null>;
  /** Gives the request to the first browser that opens it. False for any other. */
  bindClaimRequest(id: string, browser: string): Promise<boolean>;
  pollClaimRequest(
    id: string,
    pollTokenHash: string
  ): Promise<{ status: ClaimRequestStatus; expiresAt: number } | null>;
  /** The key of the lock, or null. */
  lockClaimRequest(id: string): Promise<string | null>;
  unlockClaimRequest(id: string, key: string): Promise<void>;
  finishClaimRequest(
    id: string,
    result: ApprovalResult,
    key?: string
  ): Promise<{ status: ClaimRequestStatus; ended: boolean } | null>;
};

/** Throws without the binding: a request must never be answered from a guess. */
export function claimRequests(): CreateDbWorker {
  const { env } = getCloudflareContext();
  const worker = (env as { CREATE_DB_WORKER?: CreateDbWorker } | undefined)
    ?.CREATE_DB_WORKER;
  if (!worker) {
    throw new Error("The create-db worker is not bound");
  }
  return worker;
}

/** Off unless this worker has `AGENT_CLAIM` set to `on`. */
export function agentClaimEnabled(): boolean {
  return process.env.AGENT_CLAIM === "on";
}

export function isRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

/** 122 random bits. */
export function newRequestId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

/** 256 random bits: the poll token, and the value that marks a browser. */
export function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    ""
  );
}

// No vowels, and no letter or digit that looks like another one.
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ23456789";

/** `BCDF-2345`: short enough to compare at a glance. It opens nothing. */
export function newMatchingCode(): string {
  const letters: string[] = [];
  while (letters.length < 8) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1));
    // 252 is the largest multiple of 28 in a byte: above it, some letters
    // would come up more often.
    if (byte < 252) letters.push(CODE_ALPHABET[byte % CODE_ALPHABET.length]);
  }
  return `${letters.slice(0, 4).join("")}-${letters.slice(4).join("")}`;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

/**
 * The status as it can be told now. `expired` and `cancelled` say that nothing
 * was changed. After an attempt without a clear answer that needs a fresh look
 * at the database, made when the attempt can no longer move it.
 */
export async function settledStatus({
  status,
  attempt,
  projectID,
}: ClaimRequestView): Promise<ClaimRequestStatus> {
  if ((status !== "expired" && status !== "uncertain") || attempt === "none") {
    return status;
  }
  if (attempt === "open") return "uncertain";
  const { state } = await readProjectStatus(projectID);
  if (state !== "unclaimed") return "uncertain";
  return status === "expired" ? "expired" : "cancelled";
}
