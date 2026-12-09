import { NextRequest, NextResponse } from "next/server";
import { buildAuthUrl } from "@/lib/auth-url";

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

  return NextResponse.json({ authUrl });
}
