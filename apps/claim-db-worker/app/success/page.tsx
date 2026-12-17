import { connection } from "next/server";
import { Suspense } from "react";
import { getEnv } from "@/lib/env";
import { SuccessContent } from "./SuccessContent";

export default async function SuccessPage() {
  // Rendered per request, so the PostHog key and host come from the worker's
  // runtime settings, the same ones the server-side events use.
  await connection();
  const env = getEnv();

  return (
    <Suspense fallback={<div>Loading...</div>}>
      <SuccessContent
        analytics={{ key: env.POSTHOG_API_KEY, host: env.POSTHOG_PROXY_HOST }}
      />
    </Suspense>
  );
}
