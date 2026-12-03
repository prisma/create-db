import { connection } from "next/server";
import { Suspense } from "react";
import { getEnv } from "@/lib/env";
import { ClaimContent } from "./ClaimContent";

export default async function ClaimPage() {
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
