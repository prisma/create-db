import { readAcqSource } from "@/lib/acq-source";
import { type ClaimCallback, claimCallbackUrl } from "@/lib/claim-callback";
import type { ClaimPageVariant } from "@/lib/claim-page-variant";
import type { SignInMethod } from "@/lib/sign-in-method";

/**
 * Sends the browser to sign in for a claim, in this tab. The sign-in callback
 * then claims the database.
 */
export async function startClaimSignIn(
  callback: ClaimCallback,
  utm?: Record<string, string | undefined>,
  { method, variant }: { method?: SignInMethod; variant?: ClaimPageVariant } = {}
): Promise<void> {
  const redirectUri = claimCallbackUrl(window.location.origin, callback);

  const response = await fetch("/api/auth/url", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      redirectUri: redirectUri.toString(),
      // The CLI's tags on the claim page's URL; the server keeps known values only.
      utm,
      // Where the visitor came from before prisma.io, if a prisma.io link
      // brought them here; the server keeps known values only.
      source: readAcqSource(),
      // The way to sign in the visitor picked, if the page offered a choice.
      method,
      // The page they saw, so a sign-up can be credited to it.
      variant,
    }),
  });

  if (!response.ok) {
    throw new Error("Failed to get auth URL");
  }

  const data = (await response.json()) as { authUrl?: string };
  if (!data.authUrl) {
    throw new Error("Missing auth URL");
  }
  window.location.assign(data.authUrl);
}
