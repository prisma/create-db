"use client";

import { Suspense, useEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { sendAnalyticsEvent } from "@/lib/analytics-client";
import { acqSourceProperties, rememberAcqSource } from "@/lib/acq-source";

function PageViewTrackerContent() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = searchParams?.toString() ?? "";

  useEffect(() => {
    if (!pathname || typeof window === "undefined") return;

    const fullPath = search ? `${pathname}?${search}` : pathname;
    const source = rememberAcqSource(window.location.search, document.referrer);
    void sendAnalyticsEvent("create_db:claim_page_viewed", {
      ...acqSourceProperties(source),
      path: pathname,
      full_path: fullPath,
      url: window.location.href,
      referrer: document.referrer || "",
      timestamp: new Date().toISOString(),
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
