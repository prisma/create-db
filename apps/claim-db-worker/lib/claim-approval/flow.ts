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
import type { ApprovalResult } from "./names";
import {
  type ApprovalPage,
  type Fact,
  type Notice,
  parseNotice,
  renderApprovalPage,
} from "./page";
import {
  type ClaimRequestView,
  agentClaimEnabled,
  claimRequests,
  isRequestId,
} from "./requests";
import { readSession, sealSession, sessionCookie } from "./session";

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
    text: "Ask your agent to try again. Nothing was changed.",
  });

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
  return request.headers.get("origin") === getBaseUrl(request);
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

type Loaded = { id: string; view: ClaimRequestView };

/** The request behind the page, or the answer to give without one. */
async function load(
  request: NextRequest,
  id: string | null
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
    return view ? { id, view } : notFound();
  } catch {
    console.error("Failed to read a claim request");
    return unavailable();
  }
}

/** Ends the request, and counts it when this call is the one that ended it. */
async function finish(
  { id, view }: Loaded,
  result: ApprovalResult,
  key?: string
): Promise<boolean> {
  const finished = await claimRequests().finishClaimRequest(id, result, key);
  if (!finished?.ended) return false;
  track(view)("create_db:claim_approval_finished", {
    "approval-result": result,
  });
  return true;
}

/** How a database that create-db no longer has left it. Never by whom. */
async function goneResult(projectID: string): Promise<ApprovalResult> {
  const { outcome } = await readProjectStatus(projectID);
  if (outcome === "claimed") return "already_claimed";
  return outcome === "deleted" ? "deleted" : "gone";
}

/** The CLI names a database after the time it was created, which reads better as one. */
function databaseFact(name: string | undefined, projectID: string): Fact {
  const created = parseDeletionDate(name);
  return created === undefined
    ? { label: "Database", value: name ?? projectID }
    : { label: "Database created", value: formatUtcMinute(created) };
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
  const loaded = await load(request, requestId);
  if (loaded instanceof Response) return loaded;
  const { id, view } = loaded;
  const notice = parseNotice(request.nextUrl.searchParams.get("notice"));

  if (view.status !== "waiting") {
    return renderApprovalPage(await resultPage(request, loaded));
  }

  const client = CLIENT_NAMES[view.client] ?? "An agent";
  const code: Fact = { label: "Code in your terminal", value: view.code };
  const session = await readSession(request, id);

  // This browser kept the database, but ending the request failed.
  if (session?.step === "kept") {
    await finish(loaded, "kept").catch(() => {});
    return renderApprovalPage(
      await resultPage(request, { id, view: { ...view, status: "kept" } })
    );
  }

  if (session?.step !== "signed-in") {
    track(view)("create_db:claim_approval_viewed");
    return renderApprovalPage({
      title: "Keep this database?",
      text: `${client} asks you to keep a temporary database in your Prisma account. It's free, and you need no card. Go on only if you asked for this and the code is the one in your terminal.`,
      notice,
      facts: [code, ...(await deletionFact(view.projectID))],
      actions: [
        { action: "sign-in", label: "Sign in to go on", primary: true },
        { action: "cancel", label: "Don't keep it" },
      ],
    });
  }

  let name: string | undefined;
  try {
    const project = (await validateProject(view.projectID)) as {
      data?: { name?: unknown };
    };
    if (typeof project?.data?.name === "string") name = project.data.name;
  } catch (error) {
    if (!isProjectGone(error)) return unavailable();
    if (view.attempted) {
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
    return renderApprovalPage(
      await resultPage(request, { id, view: { ...view, status: result } })
    );
  }

  return renderApprovalPage({
    title: "Keep this database?",
    text: "It moves to this workspace and is no longer temporary. Your agent learns that you kept it, and nothing about your account.",
    notice,
    facts: [
      { label: "Account", value: session.email },
      { label: "Workspace", value: session.workspaceName },
      databaseFact(name, view.projectID),
      ...(await deletionFact(view.projectID)),
      code,
    ],
    confirmation: session.confirmation,
    actions: [
      { action: "keep", label: "Keep this database", primary: true },
      { action: "sign-in", label: "Use another account or workspace" },
      { action: "cancel", label: "Don't keep it" },
    ],
  });
}

async function resultPage(
  request: NextRequest,
  { id, view }: Loaded
): Promise<ApprovalPage> {
  switch (view.status) {
    case "kept": {
      // The ids are in the browser that approved, and nowhere else.
      const session = await readSession(request, id);
      const ids =
        session?.step === "kept"
          ? [
              session.workspaceId,
              view.projectID.replace(/^proj_/, ""),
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
  if (!isSameOrigin(request)) {
    return new Response("Forbidden", { status: 403 });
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
        return await finishEvenIfClosed(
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
  const url = new URL(
    buildAuthUrl(getEnv().CLIENT_ID, callbackUrl(request, id), {
      utm_source: "create-db",
      utm_medium: "cli",
      utm_content: "approval",
    })
  );
  url.searchParams.set("state", state);
  track(view)("create_db:claim_sign_in_started");
  return new Response(null, {
    status: 303,
    headers: {
      Location: url.toString(),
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
  if (view.attempted) {
    // An earlier Keep may have worked after all. The page then finds out.
    try {
      await validateProject(view.projectID);
    } catch (error) {
      if (isProjectGone(error)) return backToPage(request, id);
      throw error;
    }
  }
  return (await finish(loaded, "cancelled"))
    ? backToPage(request, id, { cookie: sessionCookie(request, null) })
    : backToPage(request, id, { notice: "busy" });
}

/** The move goes on when the person closes the tab. */
function finishEvenIfClosed(work: Promise<Response>): Promise<Response> {
  try {
    getCloudflareContext().ctx.waitUntil(work.catch(() => {}));
  } catch {
    // Outside a Worker it runs best effort.
  }
  return work;
}

/** Below the create-db worker's `LOCK_MS`, so an attempt ends before its lock. */
const TRANSFER_TIMEOUT_MS = 45 * 1000;

/** `unknown`: the answer was lost, and the database may have moved. */
async function transfer(
  projectID: string,
  accessToken: string
): Promise<"moved" | "refused" | "unknown"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"unknown">((resolve) => {
    timer = setTimeout(() => resolve("unknown"), TRANSFER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      transferProject(projectID, accessToken).then(({ success }) =>
        success ? ("moved" as const) : ("refused" as const)
      ),
      timeout,
    ]);
  } catch {
    return "unknown";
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

  const result = await transfer(projectID, session.accessToken);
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
    await finish(loaded, "cancelled");
    return backToPage(request, id, { cookie: sessionCookie(request, null) });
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
