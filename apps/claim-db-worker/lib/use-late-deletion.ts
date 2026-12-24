"use client";

import { useEffect, useState } from "react";
import { type DeletionNotice, describeDeletion } from "@/lib/deletion-time";

// The status API gives its own lookup 1.5 s; the rest is for the network.
const GIVE_UP_MS = 3000;

/**
 * The deletion time of `projectID`, asked for once from the browser after
 * hydration, for a page the server had to render without it. Pass null to ask
 * nothing. Undefined until there is an answer, and for good when the request
 * fails, is too slow or has no time: nothing is retried or reported.
 */
export function useLateDeletion(
  projectID: string | null
): DeletionNotice | undefined {
  const [late, setLate] = useState<{
    projectID: string;
    deletion?: DeletionNotice;
  }>();

  useEffect(() => {
    if (!projectID) return;
    const controller = new AbortController();
    // Strict mode runs the effect, its cleanup and the effect again before
    // this timer fires, so that is still one request.
    const start = setTimeout(async () => {
      try {
        const response = await fetch(
          `/api/status?projectID=${encodeURIComponent(projectID)}`,
          { signal: controller.signal }
        );
        if (!response.ok) return;
        const { deletionDate } = (await response.json()) as {
          deletionDate?: string;
        };
        // The time left is counted from the response's own Date header: the
        // browser's clock can be wrong. Without the header, nothing is shown.
        const now = Date.parse(response.headers.get("date") ?? "");
        setLate({ projectID, deletion: describeDeletion(deletionDate, now) });
      } catch {
        // The page keeps the text it has.
      }
    }, 0);
    const giveUp = setTimeout(() => controller.abort(), GIVE_UP_MS);
    return () => {
      clearTimeout(start);
      clearTimeout(giveUp);
      controller.abort();
    };
  }, [projectID]);

  return late?.projectID === projectID ? late?.deletion : undefined;
}
