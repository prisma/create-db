import type { NextRequest } from "next/server";
import { getEnv } from "@/lib/env";

/**
 * What this browser did for one claim request, in one sealed cookie.
 *
 * - `signing-in`: it left for sign-in with this `state`.
 * - `signed-in`: it came back. The access token waits here until the person
 *   presses Keep, so it is never stored on our side, and neither a page
 *   script nor the agent sees it.
 * - `kept`: it approved. Only what the Console link needs is left.
 *
 * The cookie is encrypted and bound to the request's id, so it can neither be
 * read nor used for another request. One browser holds one of them.
 */
export type ApprovalSession =
  | { step: "signing-in"; state: string }
  | {
      step: "signed-in";
      /** New for every sign-in, and also in the page's form; see `keep`. */
      confirmation: string;
      accessToken: string;
      email: string;
      workspaceId: string;
      workspaceName: string;
    }
  | { step: "kept"; workspaceId: string; databaseId: string };

/** A sign-up with an email to confirm takes a while; the request ends first. */
export const SESSION_LIFETIME_MS = 10 * 60 * 1000;

// Browsers drop a cookie of more than 4096 bytes, name and attributes included.
const MAX_COOKIE_LENGTH = 3900;

function cookieName(request: NextRequest): string {
  // Browsers take a `__Host-` cookie only over HTTPS and only from this host.
  return request.nextUrl.protocol === "https:"
    ? "__Host-claim-approval"
    : "claim-approval";
}

async function sealingKey(): Promise<CryptoKey> {
  const secret = getEnv().CLIENT_SECRET;
  if (!secret) {
    throw new Error("CLIENT_SECRET is not set");
  }
  const encoder = new TextEncoder();
  const material = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    "HKDF",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: encoder.encode("create-db claim approval cookie v1"),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

function toBase64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const text = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

export async function sealSession(
  requestId: string,
  session: ApprovalSession
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoder = new TextEncoder();
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(requestId) },
    await sealingKey(),
    encoder.encode(
      JSON.stringify({ ...session, until: Date.now() + SESSION_LIFETIME_MS })
    )
  );
  const value = `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(sealed))}`;
  if (value.length > MAX_COOKIE_LENGTH) {
    throw new Error("The approval cookie is too large");
  }
  return value;
}

/** Undefined for no cookie, an old one, a changed one, or another request's. */
export async function readSession(
  request: NextRequest,
  requestId: string
): Promise<ApprovalSession | undefined> {
  const value = request.cookies.get(cookieName(request))?.value;
  const [iv, sealed] = value?.split(".") ?? [];
  if (!iv || !sealed) {
    return undefined;
  }
  try {
    const opened = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromBase64Url(iv),
        additionalData: new TextEncoder().encode(requestId),
      },
      await sealingKey(),
      fromBase64Url(sealed)
    );
    const { until, ...session } = JSON.parse(new TextDecoder().decode(opened));
    return until > Date.now() ? (session as ApprovalSession) : undefined;
  } catch {
    return undefined;
  }
}

/** The `Set-Cookie` header that stores a sealed session, or removes it. */
export function sessionCookie(request: NextRequest, value: string | null): string {
  return [
    `${cookieName(request)}=${value ?? ""}`,
    "Path=/",
    `Max-Age=${value === null ? 0 : SESSION_LIFETIME_MS / 1000}`,
    "HttpOnly",
    // Sent on the redirect back from sign-in, which is a top-level GET.
    "SameSite=Lax",
    ...(request.nextUrl.protocol === "https:" ? ["Secure"] : []),
  ].join("; ");
}
