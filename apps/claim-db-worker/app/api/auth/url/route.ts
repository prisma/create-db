import { NextRequest, NextResponse } from "next/server";
import { buildAuthUrl } from "@/lib/auth-url";
import { createClaimEventQueue } from "@/lib/analytics";
import { claimCampaign } from "@/lib/claim-campaign";
import { signInStartedProperties } from "@/lib/claim-funnel";
import { parseClaimPageVariant } from "@/lib/claim-page-variant";
import { parseSignInMethod } from "@/lib/sign-in-method";
import { generateState, rememberState } from "@/lib/sign-in-state";

export async function POST(request: NextRequest) {
  const body: {
    redirectUri: string;
    utm?: unknown;
    source?: unknown;
    method?: unknown;
    variant?: unknown;
  } = await request.json();
  const redirectUri = body.redirectUri;
  const method = parseSignInMethod(body.method);
  const clientId = process.env.CLIENT_ID;

  if (!clientId) {
    return NextResponse.json(
      { error: "Client ID not configured" },
      { status: 500 }
    );
  }

  // The claim page's own tags, from the CLI that made the database. Only
  // known command names pass; see `claimCampaign`.
  const state = generateState();
  const authUrl = buildAuthUrl(
    clientId,
    redirectUri.toString(),
    state,
    body.utm,
    body.source,
    { method, variant: parseClaimPageVariant(body.variant) }
  );

  // Step 3 of the claim funnel: the browser is sent to sign in. Only for a
  // claim's own callback URL, with its project id. `utm_content` says which
  // link they came from, such as `reminder`, also for people who already have
  // an account.
  const properties = signInStartedProperties(
    redirectUri,
    request.nextUrl.origin
  );
  if (properties) {
    const track = createClaimEventQueue();
    track("create_db:claim_sign_in_started", {
      ...properties,
      ...(method && { "sign-in-method": method }),
      utm_content: claimCampaign(body.utm).utm_content,
    });
  }

  const response = NextResponse.json({ authUrl });
  rememberState(request, response, state);
  return response;
}
