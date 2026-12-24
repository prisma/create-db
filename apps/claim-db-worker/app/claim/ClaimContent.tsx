"use client";

import { PrismaPostgresLogo } from "@/components/PrismaPostgresLogo";
import { PrismButton } from "@/components/brand/PrismButton";
import { Mascot } from "@/components/brand/Brand";
import { StatePanel } from "@/components/brand/StatePanel";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { useSearchParams, useRouter, usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  type BrowserAnalyticsConfig,
  CLAIM_BUTTON_CLICKED_EVENT,
  CLAIM_PAGE_VIEWED_CLIENT_EVENT,
  useClaimPageView,
  captureClientEvent,
} from "@/lib/analytics-browser";
import { parseRegion } from "@/lib/claim-callback";
import { startClaimSignIn } from "@/lib/start-sign-in";
import { describeDeletion } from "@/lib/deletion-time";
import { useLateDeletion } from "@/lib/use-late-deletion";
import type { ProjectOutcome, ProjectState } from "@/lib/project-status";

export function ClaimContent({
  analytics,
  state,
  outcome,
  deletionDate,
  renderedAt,
}: {
  analytics?: BrowserAnalyticsConfig;
  /** The database's state before sign-in; see `readProjectStatus`. */
  state?: ProjectState;
  /** Which of the two a `claimed_or_deleted` database was, if known. */
  outcome?: ProjectOutcome;
  /** When the database is deleted unless claimed (ISO 8601 UTC), if known. */
  deletionDate?: string;
  /** The server's clock when it rendered the page, in epoch milliseconds. */
  renderedAt?: number;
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

  useClaimPageView(analytics, CLAIM_PAGE_VIEWED_CLIENT_EVENT, projectID, state, outcome);

  // Asked for only when the server rendered the page without a time. The
  // answer changes the notice alone: a database that turns out to be claimed
  // or deleted keeps this page, so the button never changes under the pointer.
  const lateDeletion = useLateDeletion(
    deletionDate ||
      state === "claimed_or_deleted" ||
      pathname.includes("/test/")
      ? null
      : projectID
  );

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
      // Request a beacon without delaying sign-in.
      void captureClientEvent(
        analytics,
        CLAIM_BUTTON_CLICKED_EVENT,
        { "project-id": projectID },
        { beacon: true }
      );
      // Sign in in this tab, with the button left disabled: two sign-ins for
      // one database run two transfers at once, and the one that loses shows
      // "Transfer Failed" for a claim that worked.
      await startClaimSignIn(
        {
          projectID,
          // Kept for a new database in the same region, should this one
          // have expired by the time sign-in comes back.
          region: parseRegion(searchParams.get("region")),
          // The button of a deleted database asks for a new one, like the
          // expired page's.
          ...(outcome === "deleted" ? { recover: true } : {}),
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

  // Built from the props, never from the browser's clock or locale: the
  // server's HTML and the first render in the browser must be the same. A
  // late time only comes after that.
  const deletion = describeDeletion(deletionDate, renderedAt) ?? lateDeletion;

  if (state === "claimed_or_deleted" && outcome === "claimed") {
    return (
      <StatePanel>
        <Mascot expression="happy" alt="Prismo, the Prisma mascot, smiling" className="mb-8 w-28 sm:w-32" />
        <PrismaPostgresLogo />

        <h1 className="text-balance text-[clamp(2.25rem,5vw,3.75rem)] leading-[1.06]">
          Already claimed
        </h1>

        <div className="mt-10">
          <PrismButton href="https://console.prisma.io/" external size="lg">
            Open it in the Console
            <ArrowUpRight className="h-5 w-5" aria-hidden />
          </PrismButton>
        </div>

        <p className="mt-10 max-w-[48ch] text-pretty text-muted-foreground">
          Or create a new database with{" "}
          <code className="font-mono text-foreground">npx create-db@latest</code>
        </p>
      </StatePanel>
    );
  }

  if (state === "claimed_or_deleted" && outcome === "deleted") {
    return (
      <StatePanel>
        <Mascot expression="thinking" alt="Prismo, the Prisma mascot, thinking" className="mb-8 w-28 sm:w-32" />
        <PrismaPostgresLogo />

        <h1 className="text-balance text-[clamp(2.25rem,5vw,3.75rem)] leading-[1.06]">
          This database was deleted
        </h1>

        <div className="mt-10">
          <PrismButton onClick={handleClaimClick} disabled={isLoading} size="lg">
            Create and claim a new database
            <ArrowRight className="h-5 w-5" aria-hidden />
          </PrismButton>
        </div>

        <p className="mt-10 max-w-[48ch] text-pretty text-muted-foreground">
          Or create a new one with{" "}
          <code className="font-mono text-foreground">npx create-db@latest</code>
        </p>
      </StatePanel>
    );
  }

  if (state === "claimed_or_deleted") {
    return (
      <StatePanel>
        <Mascot expression="thinking" alt="Prismo, the Prisma mascot, thinking" className="mb-8 w-28 sm:w-32" />
        <PrismaPostgresLogo />

        <h1 className="text-balance text-[clamp(2.25rem,5vw,3.75rem)] leading-[1.06]">
          This database may already be claimed or expired
        </h1>

        <div className="mt-10">
          <PrismButton onClick={handleClaimClick} disabled={isLoading} size="lg">
            Sign in to check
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
          Claim database
          <ArrowRight className="h-5 w-5" aria-hidden />
        </PrismButton>
      </div>

      {/* Tall enough for the longest notice, so a late time moves nothing below it. */}
      <p className="mt-10 min-h-[2lh] max-w-[48ch] text-pretty text-muted-foreground max-[359px]:min-h-[3lh]">
        {deletion ? (
          <>
            *Deleted on{" "}
            <time
              dateTime={deletion.dateTime}
              className="font-semibold text-foreground"
            >
              {deletion.utc}
            </time>{" "}
            {`(in ${deletion.left}) unless you claim it.`}
          </>
        ) : (
          // No exact time is known. 72 hours is the longest a database lives;
          // one created with a shorter --ttl is deleted sooner.
          <>
            *Deleted{" "}
            <strong className="font-semibold text-foreground">
              within 72 hours of creation
            </strong>{" "}
            unless you claim it.
          </>
        )}
      </p>
    </StatePanel>
  );
}
