import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { checkStatusLimit } from "@/lib/server/status-limit";
import { claimPageVariant } from "@/lib/claim-page-variant";
import { getEnv } from "@/lib/env";
import { freebuffClaimTarget } from "@/lib/freebuff";
import { readProjectStatus } from "@/lib/project-status";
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

  const status =
    typeof projectID === "string" && projectID
      ? await claimPageStatus(projectID)
      : undefined;

  return (
    <Suspense fallback={<div>Loading...</div>}>
      <ClaimContent
        analytics={{ key: env.POSTHOG_API_KEY, host: env.POSTHOG_PROXY_HOST }}
        state={status?.state}
        outcome={status?.outcome}
        deletionDate={status?.deletionDate}
        claimLinkEndsAt={status?.claimLinkEndsAt}
        claimLinkEnded={status?.claimLinkEnded}
        renderedAt={status?.readAt}
        variant={
          typeof projectID === "string" && projectID
            ? claimPageVariant(projectID)
            : undefined
        }
      />
    </Suspense>
  );
}

// The status notice is optional. Give the limiter and the upstream request
// one shared deadline so a slow dependency cannot hold up sign-in.
const PAGE_STATUS_TIMEOUT_MS = 350;

// The deletion time is an extra. Its lookup has to give up this long before the
// deadline, so that a slow answer cannot cost the page its state.
const DETAIL_MARGIN_MS = 50;

async function claimPageStatus(projectID: string) {
  const startedAt = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
      controller.abort();
    }, PAGE_STATUS_TIMEOUT_MS);
  });
  try {
    const lookup = mayLookUp().then((allowed) =>
      allowed && !controller.signal.aborted
        ? readProjectStatus(
            projectID,
            controller.signal,
            PAGE_STATUS_TIMEOUT_MS -
              DETAIL_MARGIN_MS -
              (Date.now() - startedAt),
            // Nothing is left to claim, so nobody's sign-in waits: give the
            // lookup its own limit, 1 s, to say whether it was claimed or
            // deleted, instead of a page that says it doesn't know.
            () => clearTimeout(timer)
          )
        : undefined
    );
    const status = await Promise.race([lookup, deadline]);
    // This worker's clock, read once per request: the page counts the time
    // left from it, on the server and in the browser alike.
    return status && { ...status, readAt: Date.now() };
  } finally {
    clearTimeout(timer);
  }
}

async function mayLookUp(): Promise<boolean> {
  try {
    const h = await headers();
    const ip =
      h.get("cf-connecting-ip") ||
      h.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      h.get("x-real-ip") ||
      "unknown-ip";
    return (await checkStatusLimit(`GET:${ip}:/claim:status`)) === "allowed";
  } catch {
    return false;
  }
}
