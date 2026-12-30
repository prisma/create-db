import { getEnv } from "@/lib/env";
import { cookies } from "next/headers";
import { Suspense } from "react";
import { SuccessContent } from "./SuccessContent";

export default async function SuccessPage() {
  const cookieStore = await cookies();
  const confirmation = cookieStore.get("claim-result")?.value;
  const workspaceName = cookieStore.get("claim-workspace")?.value;
  const env = getEnv();
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <SuccessContent confirmation={confirmation} workspaceName={workspaceName} analytics={{ key: env.POSTHOG_API_KEY, host: env.POSTHOG_PROXY_HOST }} />
    </Suspense>
  );
}
