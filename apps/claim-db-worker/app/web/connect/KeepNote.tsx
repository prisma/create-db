"use client";

import { useDropContext } from "../../contexts/DropContext";
import { button } from "../buttons";
import { useDatabase } from "../DatabaseContext";
import { formatDeletionTime } from "../deletion-label";

/** Someone copied the connection string, in any of the page's copy buttons. */
export const WEB_CONNECTION_COPIED_EVENT = "create_db:web_connection_copied";

/**
 * Shown under the block the connection string was copied from. From then on
 * the database is used in an app, usually away from this page, so this says
 * when it is deleted and how to keep it.
 */
export function KeepNote() {
  const { dbInfo } = useDatabase();
  const { handleClaimDatabase } = useDropContext();
  if (!dbInfo.projectId || !dbInfo.expirationTime) return null;

  return (
    <div className="mt-3 flex flex-col gap-2.5 rounded-md border border-(--studio-border) bg-(--studio-canvas) p-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <p className="text-[13px] leading-5 text-(--studio-ink)">
        This database is deleted on{" "}
        <time dateTime={new Date(dbInfo.expirationTime).toISOString()} className="whitespace-nowrap">
          {formatDeletionTime(dbInfo.expirationTime)}
        </time>
        . Claim it to keep it and its data.
      </p>
      <button
        type="button"
        onClick={() => handleClaimDatabase("connect_copy")}
        className={`${button.secondary} shrink-0`}
      >
        Keep it for free
      </button>
    </div>
  );
}
