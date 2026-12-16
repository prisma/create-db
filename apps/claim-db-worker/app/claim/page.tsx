import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { getEnv } from "@/lib/env";
import { freebuffClaimTarget } from "@/lib/freebuff";
import { readProjectStatus } from "@/lib/project-status";
import { ClaimContent } from "./ClaimContent";

export default async function ClaimPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Freebuff's claim button knows only its click id, not the project.
  const { projectID, bfcid } = await searchParams;
  if (!projectID && typeof bfcid === "string" && bfcid) {
    redirect(await freebuffClaimTarget(bfcid));
  }

  // Rendered per request, so the PostHog key and host come from the worker's
  // runtime settings, the same ones the server-side events use.
  await connection();
  const env = getEnv();

  // Before any sign-in: a database that is already claimed or deleted gets
  // its own message instead of the claim button (DR-9408). A failed lookup
  // shows today's page.
  // The lookup shares the worker's rate limit: over it, the page skips the
  // lookup and shows today's page, so a valid claim is never blocked.
  const status =
    typeof projectID === "string" && projectID && (await mayLookUp(env))
      ? await readProjectStatus(projectID)
      : undefined;

  return (
    <Suspense fallback={<div>Loading...</div>}>
      <ClaimContent
        analytics={{ key: env.POSTHOG_API_KEY, host: env.POSTHOG_PROXY_HOST }}
        state={status?.state}
      />
    </Suspense>
  );
}

async function mayLookUp(env: ReturnType<typeof getEnv>): Promise<boolean> {
  try {
    const h = await headers();
    const ip =
      h.get("cf-connecting-ip") ||
      h.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      h.get("x-real-ip") ||
      "unknown-ip";
    const { success } = await env.CLAIM_DB_RATE_LIMITER.limit({
      key: `GET:${ip}:/claim:status`,
    });
    return success;
  } catch {
    return false;
  }
}
