"use client";

import { Copy } from "lucide-react";
import { customToast } from "@/lib/custom-toast";
import { sendAnalyticsEvent } from "@/lib/analytics-client";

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

  // The hero's second path, given the same solid treatment as the Create
  // button beside it (components/brand/SolidButton.tsx), in white: a white
  // fill falling off to the cool grey #F4F5F7, a hairline edge, a white top
  // highlight and a soft shadow beneath. It never moves on hover; the same
  // tight ink glow comes up around it, fainter than on the ink button so the
  // white pill doesn't turn grey. On press it gives slightly. Same
  // 57.5px height as the Create button. The whole pill copies.
  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label="Copy command"
      aria-describedby="create-db-command"
      className={`group relative inline-flex cursor-pointer items-center justify-center gap-3 whitespace-nowrap rounded-full border border-black/[0.14] bg-[linear-gradient(180deg,#ffffff_0%,#f4f5f7_100%)] py-[15px] pl-5 pr-4 font-mono text-sm leading-[25.5px] text-ink shadow-[inset_0_1px_0_rgba(255,255,255,1),0_1px_2px_rgba(21,21,21,0.08),0_8px_20px_-8px_rgba(21,21,21,0.18),0_0_10px_1px_rgba(21,21,21,0)] outline-none transition-[scale,box-shadow] duration-300 ease-out hover:shadow-[inset_0_1px_0_rgba(255,255,255,1),0_1px_2px_rgba(21,21,21,0.08),0_8px_20px_-8px_rgba(21,21,21,0.18),0_0_10px_1px_rgba(21,21,21,0.16)] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ink active:scale-[0.985] active:duration-75 motion-reduce:transition-none motion-reduce:active:scale-100 sm:pl-[30px] sm:pr-[22px] sm:text-[15px] ${className}`}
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
