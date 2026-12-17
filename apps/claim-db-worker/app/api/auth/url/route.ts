import { NextRequest, NextResponse } from "next/server";
import { buildAuthUrl } from "@/lib/auth-url";
import { createClaimEventQueue } from "@/lib/analytics";
import { signInStartedProperties } from "@/lib/claim-funnel";

export async function POST(request: NextRequest) {
  const body: { redirectUri: string; utm?: unknown; source?: unknown } =
    await request.json();
  const redirectUri = body.redirectUri;
  const clientId = process.env.CLIENT_ID;

  if (!clientId) {
    return NextResponse.json(
      { error: "Client ID not configured" },
      { status: 500 }
    );
  }

  // The claim page's own tags, from the CLI that made the database. Only
  // known command names pass; see `claimCampaign`.
  const authUrl = buildAuthUrl(
    clientId,
    redirectUri.toString(),
    body.utm,
    body.source
  );

  // Step 3 of the claim funnel: the browser is sent to sign in. Only for a
  // claim's own callback URL, with its project id.
  const properties = signInStartedProperties(
    redirectUri,
    request.nextUrl.origin
  );
  if (properties) {
    const track = createClaimEventQueue();
    track("create_db:claim_sign_in_started", properties);
  }

  return NextResponse.json({ authUrl });
}
