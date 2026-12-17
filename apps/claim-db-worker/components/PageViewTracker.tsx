"use client";

import { Suspense, useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { pagePath } from "@/lib/claim-analytics";
import { sendAnalyticsEvent } from "@/lib/analytics-client";
import { acqSourceProperties, rememberAcqSource } from "@/lib/acq-source";

// document.referrer stays the same for the whole document, also across
// client-side navigations: only the first page view may use it, or it would
// pull the last touch back to an older source.
let referrerUsed = false;

function PageViewTrackerContent() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = searchParams?.toString() ?? "";

  const lastView = useRef<string | null>(null);
  useEffect(() => {
    if (!pathname || typeof window === "undefined") return;

    const view = `${pathname}?${search}`;
    if (lastView.current === view) return;
    lastView.current = view;
    const referrer = referrerUsed ? null : document.referrer;
    referrerUsed = true;
    const source = rememberAcqSource(window.location.search, referrer);
    void sendAnalyticsEvent("create_db:claim_page_viewed", {
      ...acqSourceProperties(source),
      path: pagePath(pathname),
    });
  }, [pathname, search]);

  return null;
}

export function PageViewTracker() {
  return (
    <Suspense fallback={null}>
      <PageViewTrackerContent />
    </Suspense>
  );
}
