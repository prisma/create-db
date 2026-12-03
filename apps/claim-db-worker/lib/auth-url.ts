import { claimCampaign } from "./claim-campaign";

/**
 * The `auth.prisma.io` sign-in URL for a claim. `utm` is the claim page's own
 * tags; only known values pass, see `claimCampaign`.
 */
export function buildAuthUrl(
  clientId: string,
  redirectUri: string,
  utm?: unknown
): string {
  const searchParams = new URLSearchParams();
  searchParams.set("client_id", clientId);
  searchParams.set("redirect_uri", redirectUri);
  searchParams.set("response_type", "code");
  searchParams.set("scope", "workspace:admin");
  searchParams.set("state", generateState());
  for (const [key, value] of Object.entries(claimCampaign(utm))) {
    if (value) searchParams.set(key, value);
  }

  return `https://auth.prisma.io/authorize?${searchParams.toString()}`;
}

function generateState(): string {
  return (
    Math.random().toString(36).substring(2, 15) +
    Math.random().toString(36).substring(2, 15)
  );
}
