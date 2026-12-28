import type { NextRequest, NextResponse } from "next/server";

/**
 * The OAuth `state` of the sign-ins this browser started. Each one is random,
 * goes out with the sign-in URL and is kept in a cookie; the callback goes on
 * only with a `state` from that cookie.
 *
 * A state stays valid after its first callback: a refreshed callback shows
 * the claim that worked, and the sign-in code itself works only once.
 */

/** A state lives as long as a database can, so a slow sign-up still counts. */
const MAX_AGE_SECONDS = 72 * 60 * 60;

/** Sign-ins open at once, one per tab; the oldest goes first. */
const MAX_STATES = 10;

const STATE_PATTERN = /^[a-f0-9]{32}$/;

// Browsers take a `__Host-` cookie only over HTTPS and only from this host.
function cookieName(request: NextRequest): string {
  return request.nextUrl.protocol === "https:"
    ? "__Host-claim-state"
    : "claim-state";
}

function readStates(request: NextRequest): string[] {
  const value = request.cookies.get(cookieName(request))?.value ?? "";
  return value.split(".").filter((state) => STATE_PATTERN.test(state));
}

export function generateState(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

/** Keeps `state` in the browser that gets this response. */
export function rememberState(
  request: NextRequest,
  response: NextResponse,
  state: string
): void {
  const states = [...readStates(request), state].slice(-MAX_STATES);
  response.cookies.set(cookieName(request), states.join("."), {
    httpOnly: true,
    secure: request.nextUrl.protocol === "https:",
    // Sent on the redirect back from sign-in, which is a top-level GET.
    sameSite: "lax",
    path: "/",
    maxAge: MAX_AGE_SECONDS,
  });
  response.headers.set("Cache-Control", "no-store");
}

/** True when this browser started the sign-in that came back with `state`. */
export function isKnownState(request: NextRequest, state: string): boolean {
  return readStates(request).includes(state);
}
