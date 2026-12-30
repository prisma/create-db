import { NextRequest, NextResponse } from "next/server";

export function getBaseUrl(request: NextRequest): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}

/** Cloudflare's id of the request, or a new one where there is none. */
function requestIdOf(request: NextRequest): string {
  const ray = request.headers.get("cf-ray");
  return ray && /^[a-f0-9]{16}(-[A-Z]{3})?$/.test(ray)
    ? ray
    : crypto.randomUUID();
}

/**
 * The error page. Pass the `cause` of a failure that is worth looking into:
 * it goes to the worker's log only, next to a request id that the page shows,
 * so the two can be matched. Never put a cause into `message`.
 */
export function redirectToError(
  request: NextRequest,
  title: string,
  message: string,
  cause?: string
): Response {
  const params = new URLSearchParams({
    title: title,
    message: message,
  });
  if (cause !== undefined) {
    const requestId = requestIdOf(request);
    console.error(`${title} (request ${requestId}): ${cause.slice(0, 1000)}`);
    params.set("requestId", requestId);
  }

  const baseUrl = getBaseUrl(request);
  const errorUrl = `${baseUrl}/error?${params.toString()}`;
  return NextResponse.redirect(errorUrl);
}

export function redirectToSuccess(
  request: NextRequest,
  projectID: string,
  workspaceId: string,
  databaseId: string,
  options: { recovered?: boolean; workspaceName?: string } = {}
): Response {
  const params = new URLSearchParams({
    projectID: projectID,
    workspaceId: workspaceId,
    databaseId: databaseId,
  });
  // A new database that replaced an expired one: the success page must not
  // say the app's old connection string still works (DR-10023).
  if (options.recovered) {
    params.set("recovered", "1");
  }

  const baseUrl = getBaseUrl(request);
  const successUrl = `${baseUrl}/success?${params.toString()}`;
  const response = NextResponse.redirect(successUrl);
  // Only confirm the callback's own result. A stale or edited URL still
  // offers Console access. This short-lived UI marker grants no access.
  const cookie = {
    httpOnly: true,
    secure: request.nextUrl.protocol === "https:",
    sameSite: "lax",
    path: "/success",
    maxAge: 300,
  } as const;
  response.cookies.set("claim-result", params.toString(), cookie);
  // Not in the URL, where analytics would see it and anyone could write their
  // own. Always set, so an earlier claim's name never shows on this one.
  response.cookies.set("claim-workspace", options.workspaceName ?? "", cookie);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/**
 * The page for a claim whose database was deleted before it was claimed. It
 * offers a new database in the same region, claimed in the same step.
 */
export function redirectToExpired(
  request: NextRequest,
  projectID: string,
  region?: string
): Response {
  const params = new URLSearchParams({ projectID });
  if (region) {
    params.set("region", region);
  }

  const baseUrl = getBaseUrl(request);
  return NextResponse.redirect(`${baseUrl}/expired?${params.toString()}`);
}

/**
 * The claim page of a database, to start signing in again with a click. The
 * marker makes the page say that the claim is not finished, or that the claim
 * link has ended.
 */
export function redirectToClaim(
  request: NextRequest,
  projectID: string,
  region?: string,
  marker: "unfinished" | "ended" = "unfinished"
): Response {
  const params = new URLSearchParams({ projectID, [marker]: "1" });
  if (region) {
    params.set("region", region);
  }

  const baseUrl = getBaseUrl(request);
  return NextResponse.redirect(`${baseUrl}/claim?${params.toString()}`);
}
