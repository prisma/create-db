import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { getEnv } from "@/lib/env";
import { freebuffClaimTarget } from "@/lib/freebuff";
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

  return (
    <Suspense fallback={<div>Loading...</div>}>
      <ClaimContent
        analytics={{ key: env.POSTHOG_API_KEY, host: env.POSTHOG_PROXY_HOST }}
      />
    </Suspense>
  );
}
