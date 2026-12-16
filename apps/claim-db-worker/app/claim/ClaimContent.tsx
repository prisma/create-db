"use client";

import { PrismaPostgresLogo } from "@/components/PrismaPostgresLogo";
import { PrismButton } from "@/components/brand/PrismButton";
import { Mascot } from "@/components/brand/Brand";
import { StatePanel } from "@/components/brand/StatePanel";
import { ArrowRight } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  type BrowserAnalyticsConfig,
  captureClaimPageViewedClient,
} from "@/lib/analytics-browser";
import { parseRegion } from "@/lib/claim-callback";
import { claimMessageVariant } from "@/lib/claim-variant";
import { startClaimSignIn } from "@/lib/start-sign-in";
import type { ProjectState } from "@/lib/project-status";

export function ClaimContent({
  analytics,
  state,
}: {
  analytics?: BrowserAnalyticsConfig;
  /** The database's state before sign-in; see `readProjectStatus`. */
  state?: ProjectState;
}) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const projectID = searchParams.get("projectID");
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (!projectID && !pathname.includes("/test/")) {
      router.push("/");
    }
  }, [pathname, projectID, router]);

  // Sent from the browser itself, next to the server-side view events.
  const analyticsKey = analytics?.key;
  const analyticsHost = analytics?.host;
  useEffect(() => {
    if (projectID) {
      // `claim-state` only when the server looked the database up, so views
      // of the "already claimed or expired" page can be left out of
      // page → claimed (DR-9408).
      void captureClaimPageViewedClient(
        { key: analyticsKey, host: analyticsHost },
        projectID,
        state ? { "claim-state": state } : {}
      );
    }
  }, [projectID, analyticsKey, analyticsHost, state]);

  // Back from sign-in restores this page from the bfcache with the button
  // still disabled.
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setIsLoading(false);
      }
    };
    window.addEventListener("pageshow", handlePageShow);
    return () => window.removeEventListener("pageshow", handlePageShow);
  }, []);

  if (!projectID && !pathname.includes("/test/")) {
    return null;
  }

  const handleClaimClick = async () => {
    try {
      if (!projectID) {
        throw new Error("Missing project ID");
      }

      setIsLoading(true);
      // Sign in in this tab, with the button left disabled: two sign-ins for
      // one database run two transfers at once, and the one that loses shows
      // "Transfer Failed" for a claim that worked.
      await startClaimSignIn(
        {
          projectID,
          // Kept for a new database in the same region, should this one
          // have expired by the time sign-in comes back.
          region: parseRegion(searchParams.get("region")),
        },
        {
          utm_source: searchParams.get("utm_source") ?? undefined,
          utm_medium: searchParams.get("utm_medium") ?? undefined,
          utm_content: searchParams.get("utm_content") ?? undefined,
        }
      );
    } catch (error) {
      console.error("Error:", error);
      setIsLoading(false);
    }
  };

  if (state === "claimed_or_deleted") {
    return (
      <StatePanel>
        <Mascot expression="thinking" alt="Prismo, the Prisma mascot, thinking" className="mb-8 w-28 sm:w-32" />
        <PrismaPostgresLogo />

        <h1 className="text-balance text-[clamp(2.25rem,5vw,3.75rem)] leading-[1.06]">
          Already claimed or expired
        </h1>

        <p className="mt-6 max-w-2xl text-pretty text-lg text-muted-foreground sm:text-xl">
          This database was claimed into a Prisma account, or deleted because
          it wasn&apos;t claimed in time. Sign in: if it&apos;s yours, we open
          it. If it was deleted, you get a new one in one click.
        </p>

        <div className="mt-10">
          <PrismButton onClick={handleClaimClick} disabled={isLoading} size="lg">
            Sign in to find it
            <ArrowRight className="h-5 w-5" aria-hidden />
          </PrismButton>
        </div>

        <p className="mt-10 max-w-[48ch] text-pretty text-muted-foreground">
          Or create a new database with{" "}
          <code className="font-mono text-foreground">npx create-db@latest</code>
        </p>
      </StatePanel>
    );
  }

  return (
    <StatePanel>
      <Mascot expression="salute" alt="Prismo, the Prisma mascot, saluting" className="mb-8 w-28 sm:w-32" />
      <PrismaPostgresLogo />

      <h1 className="text-balance text-[clamp(2.25rem,5vw,3.75rem)] leading-[1.06]">
        Claim your database
        <span className="text-muted-foreground">*</span>
      </h1>

      <div className="mt-10">
        <PrismButton onClick={handleClaimClick} disabled={isLoading} size="lg">
          {projectID && claimMessageVariant(projectID) === "b"
            ? "Keep it free, no card"
            : "Claim database"}
          <ArrowRight className="h-5 w-5" aria-hidden />
        </PrismButton>
      </div>

      <p className="mt-10 max-w-[48ch] text-pretty text-muted-foreground">
        *Your database will be{" "}
        <strong className="font-semibold text-foreground">
          deleted 72 hours after creation
        </strong>{" "}
        unless you claim it.
      </p>
    </StatePanel>
  );
}
