"use client";

import { PrismaPostgresLogo } from "@/components/PrismaPostgresLogo";
import { PrismButton } from "@/components/brand/PrismButton";
import { Mascot } from "@/components/brand/Brand";
import { StatePanel } from "@/components/brand/StatePanel";
import { ArrowRight } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { DEFAULT_REGION, parseRegion } from "@/lib/claim-callback";
import { startClaimSignIn } from "@/lib/start-sign-in";

// The sign-in callback sends a claim here when its database was already
// deleted. The button signs in again (instant for a signed-in user), and the
// callback creates a new database in the same region and claims it.
function ExpiredContent() {
  const searchParams = useSearchParams();
  const projectID = searchParams.get("projectID");
  const region = parseRegion(searchParams.get("region")) ?? DEFAULT_REGION;
  const [isLoading, setIsLoading] = useState(false);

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

  const handleRecoverClick = async () => {
    try {
      if (!projectID) {
        throw new Error("Missing project ID");
      }
      // Left disabled until the browser leaves: one click, one new database.
      setIsLoading(true);
      await startClaimSignIn({ projectID, region, recover: true });
    } catch (error) {
      console.error("Error:", error);
      setIsLoading(false);
    }
  };

  return (
    <StatePanel>
      <Mascot expression="thinking" alt="Prismo, the Prisma mascot, thinking" className="mb-8 w-28 sm:w-32" />
      <PrismaPostgresLogo />

      <h1 className="text-balance text-[clamp(2.25rem,5vw,3.75rem)] leading-[1.06]">
        This database has expired
      </h1>

      <p className="mt-6 max-w-2xl text-pretty text-lg text-muted-foreground sm:text-xl">
        It was deleted because it wasn&apos;t claimed within 72 hours. Get a new
        database in <span className="font-mono text-foreground">{region}</span>,
        already claimed to your account.
      </p>

      {projectID && (
        <div className="mt-10">
          <PrismButton onClick={handleRecoverClick} disabled={isLoading} size="lg">
            Create and claim a new database
            <ArrowRight className="h-5 w-5" aria-hidden />
          </PrismButton>
        </div>
      )}

      <p className="mt-10 max-w-[48ch] text-pretty text-muted-foreground">
        The new database has its own connection string. You&apos;ll find it in
        the Prisma Console.
      </p>
    </StatePanel>
  );
}

export default function ExpiredPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <ExpiredContent />
    </Suspense>
  );
}
