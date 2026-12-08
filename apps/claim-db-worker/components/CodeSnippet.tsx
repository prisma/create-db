"use client";

import { Copy } from "lucide-react";
import { customToast } from "@/lib/custom-toast";
import { sendAnalyticsEvent } from "@/lib/analytics-client";
import { OUTLINE_PILL } from "@/components/brand/PrismButton";

export const COMMAND_COPIED_EVENT = "create_db:command_copied";

export function CodeSnippet({ className = "max-sm:w-full" }: { className?: string }) {
  const handleCopy = async () => {
    const command = "npx create-db@latest";
    try {
      await navigator.clipboard.writeText(command);
      customToast("success", "Copied to clipboard");
      // Same anonymous browser id as the page view, so a copy can be counted
      // per landing URL. The command is fixed text; nothing else is sent.
      void sendAnalyticsEvent(COMMAND_COPIED_EVENT);
    } catch {
      customToast("error", "Failed to copy to clipboard");
    }
  };

  // The hero's second path, built as the site's large outline pill (same
  // box, border, spectrum ring on hover and press on click) holding the
  // command instead of a label. The whole pill copies.
  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label="Copy command"
      aria-describedby="create-db-command"
      className={`${OUTLINE_PILL} group cursor-pointer gap-3 bg-white/70 py-[15px] pl-5 pr-4 font-mono text-sm sm:pl-[30px] sm:pr-[22px] sm:text-[15px] leading-[25.5px] text-ink backdrop-blur-sm ${className}`}
    >
      <span className="text-muted-foreground" aria-hidden>
        $
      </span>
      <span id="create-db-command" className="flex-1 whitespace-nowrap text-start font-semibold">
        npx create-db<span className="font-normal text-muted-foreground">@latest</span>
      </span>
      <Copy
        aria-hidden
        className="ml-1 size-[18px] text-muted-foreground transition-colors group-hover:text-ink"
      />
    </button>
  );
}
