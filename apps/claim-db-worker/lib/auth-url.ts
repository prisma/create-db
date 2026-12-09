import {
  FIRST_SOURCE_PARAM,
  SOURCE_PARAM,
  parseAcqSource,
} from "./acq-source";
import { claimCampaign } from "./claim-campaign";

/**
 * The `auth.prisma.io` sign-in URL for a claim. `utm` is the claim page's own
 * tags; only known values pass, see `claimCampaign`. `source` is the
 * visitor's `{ first, last }` source from prisma.io, sent as `acq_source` and
 * `first_acq_source`; only values on the fixed list pass.
 */
export function buildAuthUrl(
  clientId: string,
  redirectUri: string,
  utm?: unknown,
  source?: unknown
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
  const touches =
    source && typeof source === "object"
      ? (source as Record<string, unknown>)
      : {};
  const last = parseAcqSource(touches.last);
  const first = parseAcqSource(touches.first);
  if (last) searchParams.set(SOURCE_PARAM, last);
  if (first) searchParams.set(FIRST_SOURCE_PARAM, first);

  return `https://auth.prisma.io/authorize?${searchParams.toString()}`;
}

function generateState(): string {
  return (
    Math.random().toString(36).substring(2, 15) +
    Math.random().toString(36).substring(2, 15)
  );
}
