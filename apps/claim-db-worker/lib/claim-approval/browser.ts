import type { NextRequest } from "next/server";
import { sha256Hex } from "./requests";

/**
 * Which browser a claim request belongs to: the first one that opens its
 * page. That browser gets a random value in a cookie, and the request stores
 * only a hash of it.
 */

/** The answer can be read for an hour after a request of 10 minutes. */
const LIFETIME_S = 2 * 60 * 60;

function cookieName(request: NextRequest): string {
  // Browsers take a `__Host-` cookie only over HTTPS and only from this host.
  return request.nextUrl.protocol === "https:"
    ? "__Host-claim-browser"
    : "claim-browser";
}

/** The value this browser already has, if any. */
export function readBrowser(request: NextRequest): string | undefined {
  const value = request.cookies.get(cookieName(request))?.value;
  return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

/** What a request stores. Another one for every request, so they can't be linked. */
export function browserHash(requestId: string, browser: string): Promise<string> {
  return sha256Hex(`${requestId}:${browser}`);
}

export function browserCookie(request: NextRequest, browser: string): string {
  return [
    `${cookieName(request)}=${browser}`,
    "Path=/",
    `Max-Age=${LIFETIME_S}`,
    "HttpOnly",
    // Sent on the redirect back from sign-in, which is a top-level GET.
    "SameSite=Lax",
    ...(request.nextUrl.protocol === "https:" ? ["Secure"] : []),
  ].join("; ");
}
