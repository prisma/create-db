import { NextRequest, NextResponse } from "next/server";
import { getEnv } from "@/lib/env";
import { exchangeCodeForToken, validateProject } from "@/lib/auth-utils";
import { isInvalidGrant, isProjectGone } from "@/lib/auth-errors";
import { buildAuthUrl } from "@/lib/auth-url";
import {
  type ClaimCallback,
  DEFAULT_REGION,
  claimCallbackUrl,
  readClaimCallback,
} from "@/lib/claim-callback";
import {
  findProjectInAccount,
  readClaimedProject,
} from "@/lib/claimed-project";
import { createTemporaryDatabase } from "@/lib/create-database";
import { createClaimEventQueue } from "@/lib/analytics";
import {
  redirectToClaim,
  redirectToError,
  redirectToExpired,
  redirectToSuccess,
  getBaseUrl,
} from "@/lib/response-utils";
import { isProjectId } from "@/lib/project-status";
import { transferProject } from "@/lib/project-transfer";
import { checkClaimLink } from "@/lib/claim-link";
import { recordClaim } from "@/lib/claim-record";
import { linkFreebuffWorkspace, reportFreebuffClaim } from "@/lib/freebuff";
import { buildRateLimitKey } from "@/lib/server/ratelimit";
import { type ClaimFailureStep, readOAuthErrorCode } from "@/lib/claim-funnel";
import {
  generateState,
  isKnownState,
  rememberState,
} from "@/lib/sign-in-state";

export async function GET(request: NextRequest) {
  try {
    const env = getEnv();
    const url = new URL(request.url);
    const { searchParams } = url;

    const code = searchParams.get("code");
    const state = searchParams.get("state");
    const projectID = searchParams.get("projectID");

    const key = buildRateLimitKey(request);

    // --- Simple rate limiting ---
    const { success } = await env.CLAIM_DB_RATE_LIMITER.limit({ key });
    if (!success) {
      return NextResponse.json(
        {
          error: "rate_limited",
          message: "Rate limit exceeded. Please try again later.",
          path: url.pathname,
        },
        { status: 429 }
      );
    }

    // Validate required parameters
    if (!state) {
      return redirectToError(
        request,
        "Missing State Parameter",
        "Please try again."
      );
    }
    // The same check as `/api/status`.
    if (!isProjectId(projectID)) {
      return redirectToError(
        request,
        "Missing Project ID",
        "Please ensure you are accessing this page with a valid project ID."
      );
    }

    // Exchange authorization code for access token. The redirect URI must be
    // the one sign-in got, markers included.
    const baseUrl = getBaseUrl(request);
    const callback = readClaimCallback(searchParams, projectID);
    const redirectUri = claimCallbackUrl(baseUrl, callback);
    // Marks the claim events of a callback that came from the automatic
    // second sign-in.
    const retryProperties = callback.retry ? { "sign-in-retry": true } : {};
    const track = createClaimEventQueue();
    const failed = (step: ClaimFailureStep, alreadyClaimed?: boolean) =>
      track("create_db:claim_failed", {
        "project-id": projectID,
        "failure-step": step,
        "already-claimed": alreadyClaimed,
        ...retryProperties,
      });

    // Step 4 of the claim funnel: sign-in came back here.
    track("create_db:claim_callback_received", {
      "project-id": projectID,
      "has-code": Boolean(code),
      "oauth-error": readOAuthErrorCode(searchParams),
      recover: callback.recover,
      ...retryProperties,
    });

    // Not a sign-in this browser started, or its cookie is gone: the email was
    // confirmed in another browser, for example. Back to the page the sign-in
    // belongs to, where a click starts a new one: the expired page for a
    // replacement database, else the claim page.
    if (!isKnownState(request, state)) {
      failed("state-check");
      return callback.recover
        ? redirectToExpired(request, projectID, callback.region)
        : redirectToClaim(request, projectID, callback.region);
    }

    let tokenData;
    try {
      tokenData = await exchangeCodeForToken(code!, redirectUri.toString());
    } catch (error) {
      // A code that was already used or has expired: sign in again, once.
      // The `retry` marker on the new redirect URI stops a second round.
      if (isInvalidGrant(error) && !callback.retry && env.CLIENT_ID) {
        track("create_db:claim_sign_in_retried", {
          "project-id": projectID,
          recover: callback.recover,
        });
        const retryUri = claimCallbackUrl(baseUrl, {
          ...callback,
          retry: true,
        });
        const retryState = generateState();
        const response = NextResponse.redirect(
          buildAuthUrl(env.CLIENT_ID, retryUri.toString(), retryState)
        );
        rememberState(request, response, retryState);
        return response;
      }

      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      failed("token-exchange");
      return redirectToError(
        request,
        "Authentication Failed",
        "Failed to authenticate with Prisma. Please try again.",
        errorMessage
      );
    }

    // Validate project exists and get project data
    try {
      await validateProject(projectID);
    } catch (error) {
      const projectGone = isProjectGone(error);
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      // Claimed already, into this account? Looked up before claim_failed
      // is sent, so the event can say so: `already-claimed` marks the
      // project-check failures visible in this workspace (DR-9986).
      // A lookup that fails (rather than finding nothing) still sends the
      // event, without the property, then throws to the error page below,
      // so it never leads to a replacement database.
      let claimed: Awaited<ReturnType<typeof findProjectInAccount>> = null;
      if (projectGone) {
        try {
          claimed = await findProjectInAccount(
            projectID,
            tokenData.access_token
          );
        } catch (lookupFailure) {
          failed("project-check");
          throw lookupFailure ?? new Error("Project lookup failed");
        }
      }

      // A recovery expects the old project to be gone; that is not a new
      // failed claim.
      if (!(projectGone && callback.recover)) {
        failed("project-check", projectGone ? claimed !== null : undefined);
      }

      if (projectGone) {
        // Claimed already, into this account: show that, not "expired".
        if (claimed) {
          // Repairs what the first claim could not store.
          linkFreebuffWorkspace(projectID, claimed.workspaceId);
          recordClaim(projectID);
          track("create_db:claim_already_owned", {
            "project-id": projectID,
            "workspace-id": claimed.workspaceId,
            ...retryProperties,
          });
          return redirectToSuccess(
            request,
            projectID.replace(/^proj_/, ""),
            claimed.workspaceId,
            claimed.databaseId,
            { workspaceName: claimed.workspaceName }
          );
        }

        // A refreshed callback reuses its code. Its automatic sign-in retry
        // must not create another replacement without an explicit click.
        if (callback.recover && !callback.retry) {
          return await recoverExpiredDatabase(
            request,
            callback,
            track,
            tokenData.access_token
          );
        }
        return redirectToExpired(request, projectID, callback.region);
      }

      return redirectToError(
        request,
        "Project Not Found",
        "The project you're trying to claim doesn't exist or you don't have access to it.",
        errorMessage
      );
    }

    // The claim link can end before the database does. Checked here and not
    // before sign-in, which can start in time and come back too late.
    const claimLink = await checkClaimLink(projectID);
    if (claimLink === "ended") {
      failed("link-ended");
      return redirectToClaim(request, projectID, callback.region, "ended");
    }
    if (claimLink === "unknown") {
      failed("link-check");
      return redirectToError(
        request,
        "We couldn't check this link",
        "Nothing was changed. Please open the claim link again in a minute.",
        "No answer from the create-db worker"
      );
    }

    // Transfer the project
    const transferResult = await transferProject(
      projectID,
      tokenData.access_token
    );
    if (transferResult.success) {
      // The claim is done here. Report it before the lookups below, so
      // slow lookups or analytics cannot lose the report.
      reportFreebuffClaim(projectID);
      recordClaim(projectID);

      // Read the workspace and database ids with the user's token
      const { workspaceId, workspaceName, databaseId } = await readClaimedProject(
        projectID,
        tokenData.access_token
      );
      linkFreebuffWorkspace(projectID, workspaceId);

      track("create_db:claim_successful", {
        "project-id": projectID,
        "workspace-id": workspaceId,
        "database-id": databaseId,
        ...retryProperties,
      });

      const cleanProjectId = projectID.replace(/^proj_/, "");
      return redirectToSuccess(
        request,
        cleanProjectId,
        workspaceId,
        databaseId,
        { workspaceName }
      );
    } else {
      failed("transfer");
      return redirectToError(
        request,
        "Transfer Failed",
        "Failed to transfer the project. Please try again.",
        `Status: ${transferResult.status}\nResponse: ${transferResult.error}`
      );
    }
  } catch (error) {
    return redirectToError(
      request,
      "Unexpected Error",
      "An unexpected error occurred. Please try again.",
      error instanceof Error ? error.message : "Unknown error"
    );
  }
}

/**
 * The database to claim was deleted at the end of its lifetime. Creates a new
 * one in the same region, through the create-db worker like any other, and
 * claims it into the signed-in account with the same transfer.
 */
async function recoverExpiredDatabase(
  request: NextRequest,
  callback: ClaimCallback,
  track: ReturnType<typeof createClaimEventQueue>,
  accessToken: string
): Promise<Response> {
  const expiredProjectID = callback.projectID;
  const retryProperties = callback.retry ? { "sign-in-retry": true } : {};
  const region = callback.region ?? DEFAULT_REGION;

  let newProjectID: string | undefined;
  try {
    const created = await createTemporaryDatabase({
      region,
      utmSource: "claim_expired_recovery",
    });
    newProjectID = created.projectId;
    if (!newProjectID) {
      throw new Error("The new database has no project ID");
    }
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : "Unknown error";
    track("create_db:claim_failed", {
      "project-id": expiredProjectID,
      "failure-step": "recovery-create",
      region,
      ...retryProperties,
    });
    return redirectToError(
      request,
      "Database Not Created",
      "Failed to create a new database. Please try again.",
      errorMessage
    );
  }

  const transferResult = await transferProject(newProjectID, accessToken);
  if (!transferResult.success) {
    track("create_db:claim_failed", {
      "project-id": newProjectID,
      "expired-project-id": expiredProjectID,
      "failure-step": "recovery-transfer",
      region,
      ...retryProperties,
    });
    return redirectToError(
      request,
      "Transfer Failed",
      "Failed to transfer the project. Please try again.",
      `Status: ${transferResult.status}\nResponse: ${transferResult.error}`
    );
  }

  recordClaim(newProjectID);

  const { workspaceId, workspaceName, databaseId } = await readClaimedProject(
    newProjectID,
    accessToken
  );

  track("create_db:claim_expired_recovered", {
    "project-id": newProjectID,
    "expired-project-id": expiredProjectID,
    region,
    "workspace-id": workspaceId,
    "database-id": databaseId,
    ...retryProperties,
  });

  return redirectToSuccess(
    request,
    newProjectID.replace(/^proj_/, ""),
    workspaceId,
    databaseId,
    { recovered: true, workspaceName }
  );
}
