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
import { sendAnalyticsEvent } from "@/lib/analytics";
import { claimMessageVariant } from "@/lib/claim-variant";
import {
  redirectToError,
  redirectToExpired,
  redirectToSuccess,
  getBaseUrl,
} from "@/lib/response-utils";
import { transferProject } from "@/lib/project-transfer";
import { linkFreebuffWorkspace, reportFreebuffClaim } from "@/lib/freebuff";
import { buildRateLimitKey } from "@/lib/server/ratelimit";
import { type ClaimFailureStep, readOAuthErrorCode } from "@/lib/claim-funnel";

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
        "Please try again.",
        "The state parameter is required for security purposes."
      );
    }
    if (!projectID) {
      return redirectToError(
        request,
        "Missing Project ID",
        "Please ensure you are accessing this page with a valid project ID.",
        "The project ID parameter is required to claim your database."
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
    const failed = (
      step: ClaimFailureStep,
      error: string,
      extra: Record<string, unknown> = {}
    ) =>
      sendAnalyticsEvent(
        "create_db:claim_failed",
        {
          "project-id": projectID,
          "failure-step": step,
          error,
          ...retryProperties,
          ...extra,
        },
        request
      );

    // Step 4 of the claim funnel: sign-in came back here.
    const oauthError = readOAuthErrorCode(searchParams);
    await sendAnalyticsEvent(
      "create_db:claim_callback_received",
      {
        "project-id": projectID,
        "has-code": Boolean(code),
        ...(oauthError ? { "oauth-error": oauthError } : {}),
        ...(callback.recover ? { recover: true } : {}),
        ...retryProperties,
      }
      // No `request`: its URL holds the sign-in code and state, which must
      // not reach analytics as $current_url.
    );

    let tokenData;
    try {
      tokenData = await exchangeCodeForToken(code!, redirectUri.toString());
    } catch (error) {
      // A code that was already used or has expired: sign in again, once.
      // The `retry` marker on the new redirect URI stops a second round.
      if (isInvalidGrant(error) && !callback.retry && env.CLIENT_ID) {
        await sendAnalyticsEvent(
          "create_db:claim_sign_in_retried",
          { "project-id": projectID }
        );
        const retryUri = claimCallbackUrl(baseUrl, {
          ...callback,
          retry: true,
        });
        return NextResponse.redirect(
          buildAuthUrl(env.CLIENT_ID, retryUri.toString())
        );
      }

      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      await failed("token-exchange", errorMessage);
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
      // project-check failures that are a repeat visit rather than a lost
      // claim (DR-9986). The event and its other properties are unchanged.
      // A lookup that fails (rather than finding nothing) still sends the
      // event, without the property, then throws to the error page below,
      // so it never leads to a replacement database.
      let claimed: Awaited<ReturnType<typeof findProjectInAccount>> = null;
      let lookupError: unknown;
      if (projectGone) {
        try {
          claimed = await findProjectInAccount(
            projectID,
            tokenData.access_token
          );
        } catch (lookupFailure) {
          lookupError = lookupFailure ?? new Error("Project lookup failed");
        }
      }

      // A recovery expects the old project to be gone; that is not a new
      // failed claim.
      if (!(projectGone && callback.recover)) {
        await failed(
          "project-check",
          errorMessage,
          projectGone && lookupError === undefined
            ? { "already-claimed": claimed !== null }
            : {}
        );
      }
      if (lookupError !== undefined) {
        throw lookupError;
      }

      if (projectGone) {
        // Claimed already, into this account: show that, not "expired".
        if (claimed) {
          // Repairs a link that the first claim could not store.
          linkFreebuffWorkspace(projectID, claimed.workspaceId);
          await sendAnalyticsEvent(
            "create_db:claim_already_owned",
            {
              "project-id": projectID,
              "workspace-id": claimed.workspaceId,
              ...retryProperties,
            }
          );
          return redirectToSuccess(
            request,
            projectID.replace(/^proj_/, ""),
            claimed.workspaceId,
            claimed.databaseId
          );
        }

        if (callback.recover) {
          return await recoverExpiredDatabase(
            request,
            callback,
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

    // Transfer the project
    const transferResult = await transferProject(
      projectID,
      tokenData.access_token
    );
    if (transferResult.success) {
      // The claim is done here. Report it before the lookups below, so a
      // failed lookup or slow analytics cannot lose the report.
      reportFreebuffClaim(projectID);

      // Read the workspace and database ids with the user's token
      const { workspaceId, databaseId } = await readClaimedProject(
        projectID,
        tokenData.access_token
      );
      linkFreebuffWorkspace(projectID, workspaceId);

      await sendAnalyticsEvent(
        "create_db:claim_successful",
        {
          "project-id": projectID,
          "workspace-id": workspaceId,
          "database-id": databaseId,
          "claim-message-variant": claimMessageVariant(projectID),
          ...retryProperties,
        },
        request
      );

      const cleanProjectId = projectID.replace(/^proj_/, "");
      return redirectToSuccess(
        request,
        cleanProjectId,
        workspaceId,
        databaseId
      );
    } else {
      await failed("transfer", transferResult.error!);
      return redirectToError(
        request,
        "Transfer Failed",
        "Failed to transfer the project. Please try again.",
        `Status: ${transferResult.status}\nResponse: ${transferResult.error}`
      );
    }
  } catch (error) {
    console.error("Callback error:", error);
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
    await sendAnalyticsEvent(
      "create_db:claim_failed",
      {
        "project-id": expiredProjectID,
        "failure-step": "recovery-create",
        region,
        error: errorMessage,
        ...retryProperties,
      },
      request
    );
    return redirectToError(
      request,
      "Database Not Created",
      "Failed to create a new database. Please try again.",
      errorMessage
    );
  }

  const transferResult = await transferProject(newProjectID, accessToken);
  if (!transferResult.success) {
    await sendAnalyticsEvent(
      "create_db:claim_failed",
      {
        "project-id": newProjectID,
        "expired-project-id": expiredProjectID,
        "failure-step": "recovery-transfer",
        region,
        error: transferResult.error!,
        ...retryProperties,
      },
      request
    );
    return redirectToError(
      request,
      "Transfer Failed",
      "Failed to transfer the project. Please try again.",
      `Status: ${transferResult.status}\nResponse: ${transferResult.error}`
    );
  }

  // The new database is claimed at this point: a failed lookup must not lose
  // the event or show an error. The success page links to the Console's
  // start page without the ids.
  const { workspaceId, databaseId } = await readClaimedProject(
    newProjectID,
    accessToken
  ).catch(() => ({ workspaceId: "", databaseId: "" }));

  await sendAnalyticsEvent(
    "create_db:claim_expired_recovered",
    {
      "project-id": newProjectID,
      "expired-project-id": expiredProjectID,
      region,
      "workspace-id": workspaceId,
      "database-id": databaseId,
      ...retryProperties,
    },
    request
  );

  return redirectToSuccess(
    request,
    newProjectID.replace(/^proj_/, ""),
    workspaceId,
    databaseId
  );
}
