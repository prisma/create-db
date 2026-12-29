"use client";

import { PrismaPostgresLogo } from "@/components/PrismaPostgresLogo";
import { GoogleIcon } from "@/components/GoogleIcon";
import { PrismButton, PrismButtonOutline } from "@/components/brand/PrismButton";
import { Github } from "@/components/brand/FormaIcons";
import { Mascot } from "@/components/brand/Brand";
import { StatePanel } from "@/components/brand/StatePanel";
import { ArrowRight, ArrowUpRight, Mail } from "lucide-react";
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
import type { ClaimPageVariant } from "@/lib/claim-page-variant";
import type { SignInMethod } from "@/lib/sign-in-method";
import { startClaimSignIn } from "@/lib/start-sign-in";
import { describeDeletion } from "@/lib/deletion-time";
import { type LateStatus, useLateStatus } from "@/lib/use-late-status";
import type { ProjectOutcome, ProjectState } from "@/lib/project-status";

/**
 * In place of the deletion notice, when the page learns only in the browser
 * that there is nothing left to claim. At most two lines, like the notice.
 */
const GONE_NOTICES: Record<NonNullable<LateStatus["gone"]>, React.ReactNode> = {
  claimed: (
    <>
      <strong className="font-semibold text-foreground">
        This database is already claimed.
      </strong>{" "}
      <a href="https://console.prisma.io/" className="underline underline-offset-4">
        Open the Console
      </a>
    </>
  ),
  deleted: (
    <>
      <strong className="font-semibold text-foreground">
        This database was deleted.
      </strong>{" "}
      Sign in to create a new one.
    </>
  ),
  unknown: (
    <>
      <strong className="font-semibold text-foreground">
        This database may already be claimed or expired.
      </strong>{" "}
      Sign in to check.
    </>
  ),
};

export function ClaimContent({
  analytics,
  state,
  outcome,
  deletionDate,
  renderedAt,
  variant,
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
  /** The page's A/B test variant; see `claimPageVariant`. */
  variant?: ClaimPageVariant;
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

  // A claimed or deleted database has its own page, outside the test.
  const testedVariant = state === "claimed_or_deleted" ? undefined : variant;

  useClaimPageView(analytics, CLAIM_PAGE_VIEWED_CLIENT_EVENT, projectID, state, outcome, testedVariant);

  // Asked for only when the server rendered the page without a time, or
  // without saying which of claimed and deleted it was. The answer changes the
  // notice alone, also for a database that turns out to be claimed or deleted,
  // so the button never changes under the pointer.
  const late = useLateStatus(
    deletionDate || outcome || pathname.includes("/test/") ? null : projectID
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

  const startSignIn = async (method?: SignInMethod) => {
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
        },
        { method, variant: testedVariant }
      );
    } catch (error) {
      console.error("Error:", error);
      setIsLoading(false);
    }
  };

  const handleClaimClick = () => startSignIn();

  // Sign-in came back to a browser that did not start it; see `redirectToClaim`.
  const unfinishedNotice = searchParams.get("unfinished") === "1" && (
    <p role="status" className="mt-6 max-w-[48ch] text-pretty font-semibold text-foreground">
      Your database isn&apos;t claimed yet. Sign in once more here to finish.
    </p>
  );

  // Built from the props, never from the browser's clock or locale: the
  // server's HTML and the first render in the browser must be the same. A
  // late time only comes after that.
  const deletion = describeDeletion(deletionDate, renderedAt) ?? late?.deletion;
  const goneNotice = late?.gone && GONE_NOTICES[late.gone];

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

        {/* Tall enough for a late notice, so it does not change the page's height. */}
        <p className="mt-10 min-h-[2lh] max-w-[48ch] text-pretty text-muted-foreground max-[359px]:min-h-[3lh]">
          {late?.gone && late.gone !== "unknown" ? (
            GONE_NOTICES[late.gone]
          ) : (
            <>
              Or create a new database with{" "}
              <code className="font-mono text-foreground">npx create-db@latest</code>
            </>
          )}
        </p>
      </StatePanel>
    );
  }

  if (variant === "sign-up-options") {
    return (
      <StatePanel>
        <Mascot expression="salute" alt="Prismo, the Prisma mascot, saluting" className="mb-8 w-28 sm:w-32" />
        <PrismaPostgresLogo />

        <h1 className="text-balance text-[clamp(2.25rem,5vw,3.75rem)] leading-[1.06]">
          Sign up to keep your database
        </h1>
        {unfinishedNotice}

        <p className="mt-6 max-w-[48ch] text-pretty text-muted-foreground">
          It&apos;s free, and you don&apos;t need a card.
        </p>

        <div className="mt-8 flex w-full max-w-sm flex-col gap-3">
          <PrismButtonOutline onClick={() => startSignIn("google")} disabled={isLoading} fullWidth>
            <GoogleIcon className="h-5 w-5" />
            Continue with Google
          </PrismButtonOutline>
          <PrismButtonOutline onClick={() => startSignIn("github")} disabled={isLoading} fullWidth>
            <Github className="h-5 w-5" aria-hidden />
            Continue with GitHub
          </PrismButtonOutline>
          <PrismButtonOutline onClick={() => startSignIn("email")} disabled={isLoading} fullWidth>
            <Mail className="h-5 w-5" aria-hidden />
            Sign up with email
          </PrismButtonOutline>
        </div>

        <p className="mt-6 text-muted-foreground">
          Already have an account?{" "}
          <button
            type="button"
            onClick={() => startSignIn("login")}
            disabled={isLoading}
            className="cursor-pointer font-semibold text-foreground underline underline-offset-4 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Log in
          </button>
        </p>

        {/* Tall enough for the longest notice, so a late time moves nothing below it. */}
        <p className="mt-8 min-h-[2lh] max-w-[48ch] text-pretty text-muted-foreground max-[359px]:min-h-[3lh]">
          {goneNotice || (deletion ? (
            <>
              Deleted on{" "}
              <time
                dateTime={deletion.dateTime}
                className="font-semibold text-foreground"
              >
                {deletion.utc}
              </time>{" "}
              {`(in ${deletion.left}) unless you sign up or log in here.`}
            </>
          ) : (
            <>
              Deleted{" "}
              <strong className="font-semibold text-foreground">
                72 hours after creation or sooner
              </strong>{" "}
              unless you sign up or log in here.
            </>
          ))}
        </p>

        {/* Google and GitHub skip the login page, which shows these terms. */}
        <p className="mt-8 max-w-[52ch] text-pretty text-sm text-muted-foreground">
          By continuing, you agree to Prisma&apos;s{" "}
          <a href="https://www.pris.ly/terms" target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
            Terms of Service
          </a>{" "}
          and{" "}
          <a href="https://www.pris.ly/privacy" target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
            Privacy Policy
          </a>
          , and to receive periodic emails with updates; you can opt out anytime.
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
      {unfinishedNotice}

      <div className="mt-10">
        <PrismButton onClick={handleClaimClick} disabled={isLoading} size="lg">
          Claim database
          <ArrowRight className="h-5 w-5" aria-hidden />
        </PrismButton>
      </div>

      {/* Tall enough for the longest notice, so a late time moves nothing below it. */}
      <p className="mt-10 min-h-[2lh] max-w-[48ch] text-pretty text-muted-foreground max-[359px]:min-h-[3lh]">
        {goneNotice ? (
          <>*{goneNotice}</>
        ) : deletion ? (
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
          // No exact time is known, and this has to hold for a database created
          // with a shorter --ttl too: 72 hours is the longest one lives.
          <>
            *Deleted{" "}
            <strong className="font-semibold text-foreground">
              72 hours after creation or sooner
            </strong>{" "}
            unless you claim it.
          </>
        )}
      </p>
    </StatePanel>
  );
}
