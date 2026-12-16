"use client";

import { PrismaPostgresLogo } from "@/components/PrismaPostgresLogo";
import { PrismButton } from "@/components/brand/PrismButton";
import { Mascot } from "@/components/brand/Brand";
import { StatePanel } from "@/components/brand/StatePanel";
import { ArrowUpRight } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

function SuccessContent() {
  const searchParams = useSearchParams();
  const projectID = searchParams.get("projectID");
  const workspaceId = searchParams.get("workspaceId");
  const databaseId = searchParams.get("databaseId");
  // Set by the callback when the claim replaced an expired database.
  const recovered = searchParams.get("recovered") === "1";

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

      {/* DR-10023: the claim ends the job. Say the database is kept, and
          offer the Console as an option, not as a next setup step. A
          recovered claim is a new database with its own connection string,
          so it says so. */}
      <h1 className="text-balance text-[clamp(2.25rem,5vw,3.75rem)] leading-[1.06]">
        {recovered ? "Your new database is saved" : "Your database is saved"}
      </h1>

      <p className="mt-6 max-w-2xl text-pretty text-lg text-muted-foreground sm:text-xl">
        {recovered
          ? "It's in your Prisma account and won't be deleted. It has its own connection string: copy it from the Console into your app."
          : "It's in your Prisma account now and won't be deleted."}
      </p>

      <div className="mt-10">
        <PrismButton href={consoleUrl} external size="lg">
          Open it in the Console
          <ArrowUpRight className="h-5 w-5" aria-hidden />
        </PrismButton>
      </div>
    </StatePanel>
  );
}

export default function SuccessPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <SuccessContent />
    </Suspense>
  );
}
