import type { NextRequest } from "next/server";
import { answerKeepPage, showKeepPage } from "@/lib/keep-page/flow";
import { renderHead } from "@/lib/keep-page/page";

type Context = { params: Promise<{ token: string }> };

/** The page behind the button in the email "Keep this database?". */
export async function GET(request: NextRequest, { params }: Context) {
  return showKeepPage(request, (await params).token);
}

// Without this one, Next answers HEAD with GET, which asks the create-db worker.
export function HEAD() {
  return renderHead();
}

export async function POST(request: NextRequest, { params }: Context) {
  return answerKeepPage(request, (await params).token);
}
