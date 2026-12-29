import type { NextRequest } from "next/server";
import { answerApproval, showApproval } from "@/lib/claim-approval/flow";

type Context = { params: Promise<{ id: string }> };

/** The page where a person answers an agent's request to keep a database. */
export async function GET(request: NextRequest, { params }: Context) {
  return showApproval(request, (await params).id);
}

export async function POST(request: NextRequest, { params }: Context) {
  return answerApproval(request, (await params).id);
}
