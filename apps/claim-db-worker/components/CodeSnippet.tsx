"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { sendAnalyticsEvent } from "@/lib/analytics-client";

export const COMMAND_COPIED_EVENT = "create_db:command_copied";

const COMMAND = "npx create-db@latest";

const shortcut = () =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent)
    ? "\u2318C"
    : "Ctrl+C";

export function CodeSnippet({ className = "" }: { className?: string }) {
  // The result under the pill: "copied" after a copy, "manual" when the
  // browser blocks the clipboard and the command is selected instead. It
  // keeps its text while fading out, so only `visible` resets.
  const [result, setResult] = useState<"copied" | "manual" | null>(null);
  const [visible, setVisible] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const show = (next: "copied" | "manual") => {
    setResult(next);
    setVisible(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setVisible(false), next === "copied" ? 2000 : 4000);
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(COMMAND);
      show("copied");
      // Same anonymous browser id as the page view, so a copy can be counted
      // per landing URL. The command is fixed text; nothing else is sent.
      void sendAnalyticsEvent(COMMAND_COPIED_EVENT);
    } catch {
      // Clipboard blocked: select the command so it can be copied by hand.
      const text = document.getElementById("create-db-command");
      const selection = window.getSelection();
      if (text && selection) {
        const range = document.createRange();
        range.selectNodeContents(text);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      show("manual");
    }
  };

  // The hero's second path, given the same solid treatment as the Create
  // button beside it (components/brand/SolidButton.tsx), in white: a white
  // fill falling off to the cool grey #F4F5F7, a hairline edge, a white top
  // highlight and a soft shadow beneath. It never moves on hover; the same
  // tight ink glow comes up around it, fainter than on the ink button so the
  // white pill doesn't turn grey. On press it gives slightly. Same
  // 57.5px height as the Create button. On phones, where the two stack, it
  // drops the pill and becomes a plain command line under the Create
  // button, so that stays the one thing to tap. The whole control copies, and the
  // result shows as plain text just under the pill (positioned outside the
  // flow, so nothing moves).
  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label="Copy command"
      aria-describedby="create-db-command"
      className={`group relative inline-flex cursor-pointer items-center justify-center gap-3 whitespace-nowrap rounded-full border border-black/[0.14] bg-[linear-gradient(180deg,#ffffff_0%,#f4f5f7_100%)] py-[15px] pl-5 pr-4 font-mono text-sm leading-[25.5px] text-ink shadow-[inset_0_1px_0_rgba(255,255,255,1),0_1px_2px_rgba(21,21,21,0.08),0_8px_20px_-8px_rgba(21,21,21,0.18),0_0_6px_0_rgba(21,21,21,0)] outline-none transition-[scale,box-shadow] duration-300 ease-out hover:shadow-[inset_0_1px_0_rgba(255,255,255,1),0_1px_2px_rgba(21,21,21,0.08),0_8px_20px_-8px_rgba(21,21,21,0.18),0_0_6px_0_rgba(21,21,21,0.18)] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ink active:scale-[0.985] active:duration-75 motion-reduce:transition-none motion-reduce:active:scale-100 max-sm:gap-2 max-sm:border-transparent max-sm:bg-none max-sm:px-1 max-sm:py-1.5 max-sm:shadow-none max-sm:hover:shadow-none sm:pl-[30px] sm:pr-[22px] sm:text-[15px] ${className}`}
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
      <span
        role="status"
        className={`pointer-events-none absolute left-1/2 top-[calc(100%+0.5rem)] inline-flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap font-sans text-sm font-medium leading-none text-ink transition-opacity duration-200 motion-reduce:transition-none ${
          visible ? "opacity-100" : "opacity-0"
        }`}
      >
        {result === "copied" ? (
          <>
            <Check aria-hidden className="size-4" strokeWidth={2.5} />
            Copied
          </>
        ) : result === "manual" ? (
          `Press ${shortcut()} to copy`
        ) : null}
      </span>
    </button>
  );
}
