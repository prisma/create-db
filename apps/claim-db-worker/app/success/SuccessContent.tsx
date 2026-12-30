"use client";

import { PrismaPostgresLogo } from "@/components/PrismaPostgresLogo";
import { PrismButton } from "@/components/brand/PrismButton";
import { Mascot } from "@/components/brand/Brand";
import { StatePanel } from "@/components/brand/StatePanel";
import { ArrowUpRight } from "lucide-react";
import { useSearchParams } from "next/navigation";
import {
  type BrowserAnalyticsConfig,
  CLAIM_SUCCESS_PAGE_VIEWED_EVENT,
  useClaimPageView,
} from "@/lib/analytics-browser";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export function SuccessContent({ confirmation, workspaceName, analytics }: { confirmation?: string; workspaceName?: string; analytics?: BrowserAnalyticsConfig }) {
  const searchParams = useSearchParams();
  const projectID = searchParams.get("projectID");
  const workspaceId = searchParams.get("workspaceId");
  const databaseId = searchParams.get("databaseId");
  // Set by the callback when the claim replaced an expired database.
  const confirmed = Boolean(confirmation && confirmation === searchParams.toString());
  const recovered = confirmed && searchParams.get("recovered") === "1";

  useClaimPageView(analytics, CLAIM_SUCCESS_PAGE_VIEWED_EVENT, confirmed ? projectID : null);

  // Only id-shaped values go into the Console path; anything else gets the
  // Console's start page. The host is fixed.
  const ids = [workspaceId, projectID, databaseId];
  const consoleUrl = ids.every((id) => id && ID_PATTERN.test(id))
    ? `https://console.prisma.io/${ids.join("/")}`
    : "https://console.prisma.io/";

  return (
    <StatePanel>
      <Mascot expression="happy" alt="Prismo, the Prisma mascot, smiling" className="mb-8 w-28 sm:w-32" />
      <PrismaPostgresLogo />

      <h1 className="text-balance text-[clamp(2.25rem,5vw,3.75rem)] leading-[1.06]">
        {!confirmed
          ? "Check your database in Console"
          : recovered
            ? "Your new database is ready"
            : "Your database is saved"}
      </h1>

      {recovered && (
        <p className="mt-6 max-w-2xl text-pretty text-lg text-muted-foreground sm:text-xl">
          Update your app with the new connection string from Console.
        </p>
      )}

      {confirmed && workspaceName && (
        <p className="mt-6 max-w-full break-words text-lg text-muted-foreground sm:text-xl">
          It&apos;s in your workspace <strong className="font-semibold text-foreground">{workspaceName}</strong>.
        </p>
      )}

      <div className="mt-10">
        <PrismButton href={consoleUrl} external size="lg">
          Open in Console
          <ArrowUpRight className="h-5 w-5" aria-hidden />
        </PrismButton>
      </div>
    </StatePanel>
  );
}
