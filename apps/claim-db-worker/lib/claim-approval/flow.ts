import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { NextRequest } from "next/server";
import { createClaimEventQueue } from "@/lib/analytics";
import { isProjectGone } from "@/lib/auth-errors";
import { buildAuthUrl } from "@/lib/auth-url";
import { exchangeCodeForToken, validateProject } from "@/lib/auth-utils";
import { type ClaimFailureStep, readOAuthErrorCode } from "@/lib/claim-funnel";
import { recordClaim } from "@/lib/claim-record";
import { findProjectInAccount, readClaimedProject } from "@/lib/claimed-project";
import { formatUtcMinute, parseDeletionDate } from "@/lib/deletion-time";
import { getEnv } from "@/lib/env";
import { linkFreebuffWorkspace, reportFreebuffClaim } from "@/lib/freebuff";
import { readProjectStatus } from "@/lib/project-status";
import { transferProject } from "@/lib/project-transfer";
import { getBaseUrl } from "@/lib/response-utils";
import { checkStatusLimit } from "@/lib/server/status-limit";
import { getClientIP } from "@/lib/server/ratelimit";
import { readAccount } from "./account";
import { browserCookie, browserHash, readBrowser } from "./browser";
import type { ApprovalResult } from "./names";
import {
  type ApprovalPage,
  type Fact,
  type Notice,
  parseNotice,
  renderApprovalPage,
} from "./page";
import {
  type ClaimRequestStatus,
  type ClaimRequestView,
  agentClaimEnabled,
  claimRequests,
  isRequestId,
  newSecret,
  settledStatus,
} from "./requests";
import {
  type ApprovalSession,
  readSession,
  sealSession,
  sessionCookie,
} from "./session";

const CLIENT_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
};

const CONSOLE_URL = "https://console.prisma.io/";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

const notFound = () =>
  renderApprovalPage({
    status: 404,
    title: "This page is no longer here",
    text: "Ask your agent to try again.",
  });

const otherBrowser = () =>
  renderApprovalPage({
    status: 403,
    title: "This request belongs to another browser",
    text: "It works only in the browser that opened it first, with cookies allowed. Go on there, or ask your agent to run the command again.",
  });

const forbidden = () => new Response("Forbidden", { status: 403 });

const unavailable = () =>
  renderApprovalPage({
    status: 503,
    title: "Please try again in a minute",
    text: "We couldn't load this request. Reload the page to go on.",
  });

function approvalPath(id: string): string {
  return `/keep/${id}`;
}

/** After a form or a sign-in: always a GET of the page, so a reload repeats nothing. */
function backToPage(
  request: NextRequest,
  id: string,
  { notice, cookie }: { notice?: Notice; cookie?: string } = {}
): Response {
  const url = new URL(approvalPath(id), getBaseUrl(request));
  if (notice) url.searchParams.set("notice", notice);
  const headers = new Headers({
    Location: url.toString(),
    "Cache-Control": "no-store",
  });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/** The sign-in callback: the claim page's own, with the request's id. */
function callbackUrl(request: NextRequest, id: string): string {
  const url = new URL("/api/auth/callback", getBaseUrl(request));
  url.searchParams.set("approval", id);
  return url.toString();
}

/**
 * Only a form on the page itself. Every browser sends `Origin` with a POST,
 * so a request without one is refused too.
 */
function isSameOrigin(request: NextRequest): boolean {
  const site = request.headers.get("sec-fetch-site");
  return (
    request.headers.get("origin") === getBaseUrl(request) &&
    (!site || site === "same-origin")
  );
}

/**
 * The page is for a person who looks at it in a tab of their own: a link or a
 * form, never a script's request or a frame. A browser too old to say which it
 * is sends neither header.
 */
function isPageVisit(request: NextRequest): boolean {
  const mode = request.headers.get("sec-fetch-mode");
  const dest = request.headers.get("sec-fetch-dest");
  return (!mode || mode === "navigate") && (!dest || dest === "document");
}

function track(view: ClaimRequestView) {
  const send = createClaimEventQueue();
  return (
    event: `create_db:claim_${string}`,
    properties: Record<string, unknown> = {}
  ) =>
    send(event, {
      "project-id": view.projectID,
      "claim-route": "approval",
      "approval-client": view.client,
      ...properties,
    });
}

type Loaded = { id: string; view: ClaimRequestView; cookies: string[] };

/**
 * The request behind the page, or the answer to give without one. Only for the
 * browser the request belongs to. With `first`, a browser can become that one.
 */
async function load(
  request: NextRequest,
  id: string | null,
  { first = false } = {}
): Promise<Loaded | Response> {
  if (!agentClaimEnabled() || !isRequestId(id)) {
    return notFound();
  }
  // Without the id: a limit per address must not grow with the ids it tries.
  const limit = await checkStatusLimit(
    `${request.method}:${getClientIP(request)}:/keep`
  );
  if (limit !== "allowed") {
    return unavailable();
  }
  try {
    const view = await claimRequests().readClaimRequest(id);
    if (!view) return notFound();
    const known = readBrowser(request);
    const browser = known ?? (first ? newSecret() : undefined);
    if (!browser) return otherBrowser();
    const hash = await browserHash(id, browser);
    const mine = view.browser
      ? view.browser === hash
      : first && (await claimRequests().bindClaimRequest(id, hash));
    return mine
      ? { id, view, cookies: [browserCookie(request, browser)] }
      : otherBrowser();
  } catch {
    console.error("Failed to read a claim request");
    return unavailable();
  }
}

/**
 * Ends the request, and counts it when this call is the one that ended it.
 * Answers how it ended, or undefined when another call was first.
 */
async function finish(
  { id, view }: Loaded,
  result: ApprovalResult,
  key?: string
): Promise<ClaimRequestStatus | undefined> {
  const finished = await claimRequests().finishClaimRequest(id, result, key);
  if (!finished?.ended) return undefined;
  track(view)("create_db:claim_approval_finished", {
    "approval-result": finished.status,
  });
  return finished.status;
}

/** How a database that create-db no longer has left it. Never by whom. */
async function goneResult(projectID: string): Promise<ApprovalResult> {
  const { outcome } = await readProjectStatus(projectID);
  if (outcome === "claimed") return "already_claimed";
  return outcome === "deleted" ? "deleted" : "gone";
}

/** The code and the database, both as the terminal shows them. */
function requestFacts(view: ClaimRequestView): Fact[] {
  return [
    { label: "Code in your terminal", value: view.code },
    { label: "Database", value: view.projectID },
  ];
}

/** When Prisma created the database, by its own record. */
function creationFact(project: unknown): Fact[] {
  const { data } = (project ?? {}) as { data?: { createdAt?: unknown } };
  const time = parseDeletionDate(data?.createdAt);
  return time === undefined
    ? []
    : [{ label: "Created", value: formatUtcMinute(time) }];
}

async function deletionFact(projectID: string): Promise<Fact[]> {
  const { deletionDate } = await readProjectStatus(projectID);
  const time = parseDeletionDate(deletionDate);
  return time === undefined
    ? []
    : [{ label: "Deleted if you don't keep it", value: formatUtcMinute(time) }];
}

// --- GET /keep/<id>

export async function showApproval(
  request: NextRequest,
  requestId: string
): Promise<Response> {
  if (request.method !== "GET" || !isPageVisit(request)) {
    return forbidden();
  }
  try {
    return await approvalPage(request, requestId);
  } catch {
    // Without the error itself, which could quote a token or an account.
    console.error("Failed to show a claim request");
    return unavailable();
  }
}

async function approvalPage(
  request: NextRequest,
  requestId: string
): Promise<Response> {
  const loaded = await load(request, requestId, { first: true });
  if (loaded instanceof Response) return loaded;
  const { id, view, cookies } = loaded;
  const notice = parseNotice(request.nextUrl.searchParams.get("notice"));
  const session = await readSession(request, id);

  if (view.status !== "waiting") {
    // An attempt whose answer was lost may have moved the database after all.
    if (
      session?.step === "signed-in" &&
      view.attempt !== "none" &&
      (view.status === "expired" || view.status === "uncertain")
    ) {
      const owned = await findMovedProject(view.projectID, session.accessToken);
      if (owned) return databaseKept(request, loaded, owned);
    }
    return endedPage(request, loaded, await settledStatus(view));
  }

  // This browser kept the database, but ending the request failed.
  if (session?.step === "kept") {
    await finish(loaded, "kept").catch(() => {});
    return endedPage(request, loaded, "kept");
  }

  if (session?.step !== "signed-in") {
    track(view)("create_db:claim_approval_viewed");
    const name = CLIENT_NAMES[view.client];
    return renderApprovalPage({
      title: "Keep this database?",
      text: `${name ? `A tool that says it is ${name}` : "A tool"} asks you to keep a temporary database in your Prisma account. It's free, and you need no card. Go on only if you asked for this, and the code and the database are the ones in your terminal.`,
      notice,
      cookies,
      facts: [...requestFacts(view), ...(await deletionFact(view.projectID))],
      actions: [
        { action: "sign-in", label: "Sign in to go on", primary: true },
        { action: "cancel", label: "Don't keep it" },
      ],
    });
  }

  let project: unknown;
  try {
    project = await validateProject(view.projectID);
  } catch (error) {
    if (!isProjectGone(error)) return unavailable();
    if (view.attempt !== "none") {
      // Keep was pressed, and the answer to it was lost.
      const owned = await findProjectInAccount(
        view.projectID,
        session.accessToken
      );
      if (owned) return await databaseKept(request, loaded, owned);
    }
    // Claimed with the ordinary link in the meantime, or deleted.
    const result = await goneResult(view.projectID);
    await finish(loaded, result);
    return endedPage(request, loaded, result);
  }

  return renderApprovalPage({
    title: "Keep this database?",
    text: "It moves to this workspace and is no longer temporary. Your agent learns that you kept it, and nothing about your account. Whoever has the connection string, your agent included, can still use the database.",
    notice,
    cookies,
    facts: [
      { label: "Account", value: session.email },
      { label: "Workspace", value: session.workspaceName },
      ...requestFacts(view),
      ...creationFact(project),
      ...(await deletionFact(view.projectID)),
    ],
    confirmation: session.confirmation,
    actions: [
      { action: "keep", label: "Keep this database", primary: true },
      { action: "sign-in", label: "Use another account or workspace" },
      { action: "cancel", label: "Don't keep it" },
    ],
  });
}

/** Where the database is now, when it left create-db for this person's account. */
async function findMovedProject(projectID: string, accessToken: string) {
  try {
    await validateProject(projectID);
    return null;
  } catch (error) {
    if (!isProjectGone(error)) throw error;
    return findProjectInAccount(projectID, accessToken);
  }
}

/**
 * The page of a request that has ended. The access token has no more use
 * then, so its cookie is removed, unless the database may still move and a
 * reload has to look for it.
 */
async function endedPage(
  request: NextRequest,
  { id, view, cookies }: Loaded,
  status: ClaimRequestStatus
): Promise<Response> {
  const session = await readSession(request, id);
  const settled = status !== "uncertain" || view.attempt !== "open";
  const remove = session && session.step !== "kept" && settled;
  return renderApprovalPage({
    ...resultPage(view.projectID, status, session),
    cookies: remove ? [...cookies, sessionCookie(request, null)] : cookies,
  });
}

function resultPage(
  projectID: string,
  status: ClaimRequestStatus,
  session: ApprovalSession | undefined
): ApprovalPage {
  switch (status) {
    case "kept": {
      // The ids are in the browser that approved, and nowhere else.
      const ids =
        session?.step === "kept"
          ? [
              session.workspaceId,
              projectID.replace(/^proj_/, ""),
              session.databaseId,
            ]
          : [];
      return {
        title: "Your database is saved",
        text: "You can close this page and go back to your agent.",
        link: {
          href:
            ids.length && ids.every((value) => ID_PATTERN.test(value))
              ? `${CONSOLE_URL}${ids.join("/")}`
              : CONSOLE_URL,
          label: "Open in Console",
        },
      };
    }
    case "cancelled":
      return {
        title: "Nothing was changed",
        text: "The database stays temporary. If you change your mind before it is deleted, ask your agent again or open its claim link.",
      };
    case "expired":
      return {
        title: "This request has expired",
        text: "Nothing was changed. Ask your agent to try again, or open the database's claim link.",
      };
    case "uncertain":
      return {
        title: "We can't tell yet if it was saved",
        text: "The answer to your last try was lost. Reload this page in a few minutes, or look in your Console. If the database isn't there, it wasn't saved, and its claim link still works until it is deleted.",
        link: { href: CONSOLE_URL, label: "Open Console" },
      };
    case "deleted":
      return {
        title: "This database was deleted",
        text: "Temporary databases are deleted after a limited time. Ask your agent to create a new one.",
      };
    case "already_claimed":
      return {
        title: "This database is already claimed",
        text: "If you claimed it, it is in your Console. If it isn't there, sign in with the account you used.",
        link: { href: CONSOLE_URL, label: "Open Console" },
      };
    default:
      return {
        title: "This database is no longer here",
        text: "It was already claimed or deleted. If you claimed it, it is in your Console.",
        link: { href: CONSOLE_URL, label: "Open Console" },
      };
  }
}

// --- POST /keep/<id>

export async function answerApproval(
  request: NextRequest,
  requestId: string
): Promise<Response> {
  if (!isSameOrigin(request) || !isPageVisit(request)) {
    return forbidden();
  }
  const loaded = await load(request, requestId);
  if (loaded instanceof Response) return loaded;
  const { id, view } = loaded;
  if (view.status !== "waiting") return backToPage(request, id);

  const form = await request.formData().catch(() => undefined);
  try {
    switch (form?.get("action")) {
      case "sign-in":
        return await startSignIn(request, loaded);
      case "cancel":
        return await cancel(request, loaded);
      case "keep":
        // The move goes on when the person closes the tab.
        return await alsoAfterResponse(
          keep(request, loaded, form.get("confirmation"))
        );
      default:
        return backToPage(request, id);
    }
  } catch {
    // Without the error itself, which could quote a token or an account.
    console.error("Failed to answer a claim request");
    return backToPage(request, id, { notice: "try-again" });
  }
}

async function startSignIn(
  request: NextRequest,
  { id, view }: Loaded
): Promise<Response> {
  const state = crypto.randomUUID().replaceAll("-", "");
  const url = buildAuthUrl(getEnv().CLIENT_ID, callbackUrl(request, id), state, {
    utm_source: "create-db",
    utm_medium: "cli",
    utm_content: "approval",
  });
  track(view)("create_db:claim_sign_in_started");
  return new Response(null, {
    status: 303,
    headers: {
      Location: url,
      "Cache-Control": "no-store",
      "Set-Cookie": sessionCookie(
        request,
        await sealSession(id, { step: "signing-in", state })
      ),
    },
  });
}

async function cancel(request: NextRequest, loaded: Loaded): Promise<Response> {
  const { id, view } = loaded;
  if (view.attempt !== "none") {
    // An earlier Keep may have worked after all. The page then finds out.
    try {
      await validateProject(view.projectID);
    } catch (error) {
      if (isProjectGone(error)) return backToPage(request, id);
      throw error;
    }
  }
  // Not a plain no while that Keep can still move the database.
  const result = view.attempt === "open" ? "uncertain" : "cancelled";
  switch (await finish(loaded, result)) {
    case "cancelled":
      return backToPage(request, id, { cookie: sessionCookie(request, null) });
    case "uncertain":
      return backToPage(request, id);
    default:
      return backToPage(request, id, { notice: "busy" });
  }
}

/** Lets work go on after the response was sent, or was no longer wanted. */
function alsoAfterResponse<T>(work: Promise<T>): Promise<T> {
  try {
    getCloudflareContext().ctx.waitUntil(work.catch(() => {}));
  } catch {
    // Outside a Worker it runs best effort.
  }
  return work;
}

/** Below the create-db worker's `LOCK_MS`, so an attempt ends before its lock. */
const TRANSFER_TIMEOUT_MS = 45 * 1000;

/** `unknown`: there was no clear answer, and the database may have moved. */
type TransferResult = "moved" | "refused" | "unknown";

async function transfer(
  projectID: string,
  accessToken: string
): Promise<TransferResult> {
  try {
    const { success, status = 500 } = await transferProject(
      projectID,
      accessToken
    );
    if (success) return "moved";
    // A timeout or a server error doesn't say how far the move got.
    return status < 500 && status !== 408 ? "refused" : "unknown";
  } catch {
    return "unknown";
  }
}

/** The result, or `unknown` when it takes too long. */
async function inTime(result: Promise<TransferResult>): Promise<TransferResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"unknown">((resolve) => {
    timer = setTimeout(() => resolve("unknown"), TRANSFER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([result, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The person pressed Keep. The request is locked first, so a double click, a
 * second tab or a second person cannot move the database twice. When it is
 * not certain where the database is, the lock is left to run out and the page
 * looks again, so that no answer to the agent is a guess.
 */
async function keep(
  request: NextRequest,
  loaded: Loaded,
  confirmation: FormDataEntryValue | null
): Promise<Response> {
  const { id, view } = loaded;
  const { projectID } = view;
  const session = await readSession(request, id);
  if (session?.step !== "signed-in") {
    return backToPage(request, id, { notice: "sign-in-again" });
  }
  // Another tab may have signed in with another account since this page was
  // shown. Only what the person saw is what they approved.
  if (session.confirmation !== confirmation) {
    return backToPage(request, id, { notice: "account-changed" });
  }
  const key = await claimRequests().lockClaimRequest(id);
  if (!key) {
    return backToPage(request, id, { notice: "busy" });
  }

  const moving = transfer(projectID, session.accessToken);
  const result = await inTime(moving);
  if (result === "unknown") {
    // The answer may still come, and it is the truth whatever was said by then.
    void alsoAfterResponse(
      moving.then(async (late) => {
        if (late !== "moved" || !(await finish(loaded, "kept"))) return;
        await databaseKept(
          request,
          loaded,
          { workspaceId: session.workspaceId, databaseId: "" },
          true
        );
      })
    ).catch(() => console.error("Failed to record a late transfer"));
  }
  if (result === "moved") {
    recordClaim(projectID);
    await finish(loaded, "kept").catch(() =>
      console.error("Failed to end a claim request")
    );
    // Only for the event and the Console link, so it comes last.
    const { workspaceId, databaseId } = await readClaimedProject(
      projectID,
      session.accessToken
    );
    return databaseKept(
      request,
      loaded,
      { workspaceId: workspaceId || session.workspaceId, databaseId },
      true
    );
  }

  const failed = async (step: ClaimFailureStep, notice: Notice) => {
    track(view)("create_db:claim_failed", { "failure-step": step });
    return backToPage(request, id, { notice });
  };
  try {
    await validateProject(projectID);
  } catch (error) {
    if (!isProjectGone(error)) return failed("project-check", "try-again");
    const owned = await findProjectInAccount(projectID, session.accessToken);
    if (owned) return databaseKept(request, loaded, owned);
    await finish(loaded, await goneResult(projectID), key);
    return backToPage(request, id, { cookie: sessionCookie(request, null) });
  }
  // Still create-db's. After a refusal it stays there, so the person can go on.
  if (result === "refused") {
    await claimRequests().unlockClaimRequest(id, key);
    return failed("transfer", "transfer-failed");
  }
  return failed("transfer", "busy");
}

/** The database is in the person's workspace. Nothing here may report a failure. */
async function databaseKept(
  request: NextRequest,
  loaded: Loaded,
  { workspaceId, databaseId }: { workspaceId: string; databaseId: string },
  movedNow = false
): Promise<Response> {
  const { id, view } = loaded;
  const { projectID } = view;
  // On record already: they used the ordinary claim link in between.
  const claimedBefore =
    !movedNow && (await readProjectStatus(projectID)).outcome === "claimed";
  recordClaim(projectID);
  reportFreebuffClaim(projectID);
  linkFreebuffWorkspace(projectID, workspaceId);
  if (claimedBefore) {
    track(view)("create_db:claim_already_owned", {
      "workspace-id": workspaceId,
    });
  } else {
    track(view)("create_db:claim_successful", {
      "workspace-id": workspaceId,
      "database-id": databaseId,
    });
  }
  await finish(loaded, "kept").catch(() =>
    console.error("Failed to end a claim request")
  );
  return backToPage(request, id, {
    cookie: sessionCookie(
      request,
      await sealSession(id, { step: "kept", workspaceId, databaseId })
    ),
  });
}

// --- GET /api/auth/callback?approval=<id>

/**
 * Sign-in came back. This only remembers who signed in and shows the page
 * again: the database moves when the person presses Keep there.
 */
export async function completeApprovalSignIn(
  request: NextRequest
): Promise<Response> {
  try {
    return await signInCompleted(request);
  } catch {
    console.error("Failed to complete a sign-in for a claim request");
    return unavailable();
  }
}

async function signInCompleted(request: NextRequest): Promise<Response> {
  const { searchParams } = request.nextUrl;
  const loaded = await load(request, searchParams.get("approval"));
  if (loaded instanceof Response) return loaded;
  const { id, view } = loaded;
  if (view.status !== "waiting") return backToPage(request, id);

  const session = await readSession(request, id);
  // A reload of this address: the sign-in already worked.
  if (session?.step === "signed-in") return backToPage(request, id);
  if (
    session?.step !== "signing-in" ||
    session.state !== searchParams.get("state")
  ) {
    return backToPage(request, id, { notice: "sign-in-again" });
  }

  const event = track(view);
  const code = searchParams.get("code");
  const oauthError = readOAuthErrorCode(searchParams);
  event("create_db:claim_callback_received", {
    "has-code": Boolean(code),
    "oauth-error": oauthError,
  });

  if (oauthError === "access_denied") {
    return cancel(request, loaded);
  }
  if (!code) {
    return backToPage(request, id, { notice: "sign-in-failed" });
  }

  let accessToken: string;
  try {
    ({ access_token: accessToken } = await exchangeCodeForToken(
      code,
      callbackUrl(request, id)
    ));
  } catch {
    event("create_db:claim_failed", { "failure-step": "token-exchange" });
    return backToPage(request, id, { notice: "sign-in-failed" });
  }

  try {
    const account = await readAccount(accessToken);
    return backToPage(request, id, {
      cookie: sessionCookie(
        request,
        await sealSession(id, {
          step: "signed-in",
          confirmation: crypto.randomUUID(),
          accessToken,
          ...account,
        })
      ),
    });
  } catch {
    console.error("Failed to read the account of a sign-in");
    return backToPage(request, id, { notice: "account-unreadable" });
  }
}
