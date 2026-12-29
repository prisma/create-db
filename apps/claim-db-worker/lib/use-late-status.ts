"use client";

import { useEffect, useState } from "react";
import { type DeletionNotice, describeDeletion } from "@/lib/deletion-time";
import type { ProjectOutcome } from "@/lib/project-status";

// The status API gives its own lookup 1.5 s; the rest is for the network.
const GIVE_UP_MS = 3000;

export type LateStatus = {
  /** When an unclaimed database is deleted. */
  deletion?: DeletionNotice;
  /** Set when the database is no longer waiting to be claimed; `unknown` when there is no record of why. */
  gone?: ProjectOutcome | "unknown";
};

/**
 * The deletion time of `projectID`, or that it was claimed or deleted already,
 * asked for once from the browser after hydration, for a page the server had
 * to render without it. Pass null to ask nothing. Undefined until there is an
 * answer, and for good when the request fails or is too slow: nothing is
 * retried or reported.
 */
export function useLateStatus(
  projectID: string | null
): LateStatus | undefined {
  const [late, setLate] = useState<LateStatus & { projectID: string }>();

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
        const { state, outcome, deletionDate } = (await response.json()) as {
          state?: string;
          outcome?: string;
          deletionDate?: string;
        };
        if (state === "claimed_or_deleted") {
          const known = outcome === "claimed" || outcome === "deleted";
          setLate({ projectID, gone: known ? outcome : "unknown" });
          return;
        }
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

  return late?.projectID === projectID ? late : undefined;
}
