import {
  FIRST_SOURCE_PARAM,
  SOURCE_PARAM,
  parseAcqSource,
} from "./acq-source";
import { claimCampaign } from "./claim-campaign";
import type { ClaimPageVariant } from "./claim-page-variant";
import type { SignInMethod } from "./sign-in-method";

const AUTH_ORIGIN = "https://auth.prisma.io";

// The sign-in pages that go straight to one way to sign up. Without one,
// `/authorize` shows the login page, or goes on with a session it finds.
const METHOD_PATHS: Partial<Record<SignInMethod, string>> = {
  google: "/login/google",
  github: "/login/github",
  email: "/sign-up",
};

/**
 * The `auth.prisma.io` sign-in URL for a claim. `utm` is the claim page's own
 * tags; only known values pass, see `claimCampaign`. `source` is the
 * visitor's `{ first, last }` source from prisma.io, sent as `acq_source` and
 * `first_acq_source`; only values on the fixed list pass. With a `method`, it
 * starts that way to sign in, which then returns to the same `/authorize`.
 * `variant` goes out as `exp_claim-page`, which the sign-up is recorded with.
 */
export function buildAuthUrl(
  clientId: string,
  redirectUri: string,
  utm?: unknown,
  source?: unknown,
  { method, variant }: { method?: SignInMethod; variant?: ClaimPageVariant } = {}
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

  if (variant) searchParams.set("exp_claim-page", variant);

  const authorize = `/authorize?${searchParams.toString()}`;
  const path = method && METHOD_PATHS[method];
  return path
    ? `${AUTH_ORIGIN}${path}?${new URLSearchParams({ returnTo: authorize })}`
    : `${AUTH_ORIGIN}${authorize}`;
}

function generateState(): string {
  return (
    Math.random().toString(36).substring(2, 15) +
    Math.random().toString(36).substring(2, 15)
  );
}
