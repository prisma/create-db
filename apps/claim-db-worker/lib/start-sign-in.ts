import { readAcqSource } from "@/lib/acq-source";
import { type ClaimCallback, claimCallbackUrl } from "@/lib/claim-callback";

/**
 * Sends the browser to sign in for a claim, in this tab. The sign-in callback
 * then claims the database.
 */
export async function startClaimSignIn(
  callback: ClaimCallback,
  utm?: Record<string, string | undefined>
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
