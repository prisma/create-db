"use client";

import Image from "next/image";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { Check, Copy } from "lucide-react";
import { useDropContext } from "../app/contexts/DropContext";
import { customToast } from "@/lib/custom-toast";

function Logo() {
  return (
    <a
      target="_blank"
      rel="noopener noreferrer"
      href="https://prisma.io"
      className="flex shrink-0 items-center"
    >
      <Image src="/brand/logo.svg" alt="Prisma logo" width={110} height={28} priority />
    </a>
  );
}

// prisma.io's header at rest (components/header.tsx on the site): the same
// width, offsets and height, so the logo sits exactly where it does on the
// site at every width (x 41/65/49/65 px at 375/768/1024/1440, 50 px down).
// The home page's header uses it until it floats; every other page keeps it.
const DOCKED_BOX =
  "mt-5 h-16 max-w-[96rem] border-transparent px-10 sm:mt-7 sm:h-[4.5rem] sm:px-16 lg:px-12 xl:px-16";
const DOCKED = `mx-auto flex items-center justify-between rounded-full border ${DOCKED_BOX}`;

// The solid ink material of the home page's Create button
// (components/brand/SolidButton.tsx), at the navbar's size: a near-black fill
// falling off to ink, a hairline edge, a top highlight and a soft shadow.
// Nothing moves; on hover a tight ink glow hugs the edge.
const SOLID_PILL =
  "border border-black bg-[linear-gradient(180deg,var(--color-ink-raised)_0%,var(--color-ink)_100%)] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.14),0_1px_2px_rgba(21,21,21,0.24),0_6px_14px_-6px_rgba(21,21,21,0.4),0_0_6px_0_rgba(21,21,21,0)] transition-shadow duration-300 hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.14),0_1px_2px_rgba(21,21,21,0.24),0_6px_14px_-6px_rgba(21,21,21,0.4),0_0_6px_0_rgba(21,21,21,0.42)] motion-reduce:transition-none";

// On touch screens each part's hit area reaches 44px tall (an invisible
// strip above and below), while the pill keeps prisma.io's 36px look.
const SPLIT_PART =
  "relative flex h-full items-center pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-[5px] pointer-coarse:after:content-[''] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/70";

// Claim and its link are one destination, so they are one control: the
// pill opens the claim page now; the end section copies the same link, to
// claim later, in another browser, or by a team member. It sits where the
// site's Get Started button does, at the same height.
const noopSubscribe = () => () => {};

// How long the pointer must rest on the copy button before the popover
// opens (so passing over it does nothing), and how long it stays open after
// the pointer leaves (so it can travel into the popover).
const OPEN_DELAY = 180;
const CLOSE_DELAY = 220;

function ClaimSplitButton({
  projectId,
  onClaim,
}: {
  projectId: string;
  onClaim: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Whether the pointer is on the copy button or the popover.
  const hovering = useRef(false);
  // The origin is only known in the browser; the server renders "".
  const origin = useSyncExternalStore(
    noopSubscribe,
    () => window.location.origin,
    () => ""
  );
  const claimUrl = `${origin}/claim?projectID=${projectId}`;

  const schedule = (next: boolean, delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(next), delay);
  };
  const keepOpen = () => clearTimeout(timer.current);
  useEffect(() => () => clearTimeout(timer.current), []);

  // Escape closes it from anywhere while it's open (WCAG 1.4.13).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        clearTimeout(timer.current);
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(claimUrl);
      setCopied(true);
      // Show the result. With no pointer resting on it (touch, keyboard),
      // tuck it away again after a moment.
      setOpen(true);
      if (hovering.current) keepOpen();
      else schedule(false, 2200);
    } catch {
      customToast("error", "Couldn't copy the claim link.");
    }
  };

  return (
    <div className={`relative flex h-9 shrink-0 items-stretch rounded-full ${SOLID_PILL}`}>
      <button
        type="button"
        onClick={onClaim}
        className={`${SPLIT_PART} whitespace-nowrap rounded-l-full pl-4 pr-3 text-sm font-semibold`}
      >
        {/* Under 360px the pill is wider than the room beside the logo. */}
        Claim<span className="max-[360px]:sr-only">&nbsp;database</span>
      </button>
      <span aria-hidden className="my-2 w-px bg-white/20" />
      <button
        type="button"
        onClick={copy}
        disabled={!projectId}
        aria-label={copied ? "Claim link copied" : "Copy claim link"}
        aria-describedby="claim-link-tip"
        onPointerEnter={(e) => {
          if (e.pointerType !== "mouse") return;
          hovering.current = true;
          schedule(true, open ? 0 : OPEN_DELAY);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType !== "mouse") return;
          hovering.current = false;
          schedule(false, CLOSE_DELAY);
        }}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && schedule(true, 0)}
        onBlur={() => schedule(false, CLOSE_DELAY)}
        className={`${SPLIT_PART} rounded-r-full pl-2.5 pr-3.5 text-white/80 transition-colors hover:text-white disabled:opacity-50`}
      >
        {copied ? (
          <Check className="size-4" strokeWidth={2.5} aria-hidden />
        ) : (
          <Copy className="size-4" aria-hidden />
        )}
      </button>

      {/* The copy button's popover: what the link is for and the link
          itself, selectable by hand. It stays mounted so it can fade, and
          keeps one size whether or not it says "Copied". The strip above it
          bridges the gap from the button, so the pointer can move in. */}
      <div
        id="claim-link-tip"
        role="tooltip"
        data-open={open}
        onPointerEnter={() => {
          hovering.current = true;
          keepOpen();
        }}
        onPointerLeave={() => {
          hovering.current = false;
          schedule(false, CLOSE_DELAY);
        }}
        className="invisible absolute right-0 top-[calc(100%+10px)] z-30 w-72 max-w-[calc(100vw-3.25rem)] origin-top-right translate-y-1 scale-[0.98] cursor-auto rounded-xl border border-black/[0.08] bg-white p-3 text-left text-xs leading-snug text-muted-foreground opacity-0 shadow-[0_1px_2px_rgba(21,21,21,0.06),0_12px_32px_-12px_rgba(21,21,21,0.3)] transition-[opacity,transform,visibility] duration-150 ease-out before:absolute before:inset-x-0 before:-top-3 before:h-3 before:content-[''] data-[open=true]:visible data-[open=true]:translate-y-0 data-[open=true]:scale-100 data-[open=true]:opacity-100 motion-reduce:translate-y-0 motion-reduce:scale-100 motion-reduce:transition-opacity"
      >
        {/* Caret, under the copy icon. */}
        <span
          aria-hidden
          className="absolute -top-[5px] right-[17px] size-2.5 rotate-45 rounded-[2px] border-l border-t border-black/[0.08] bg-white"
        />
        <span className="flex items-center gap-1.5 font-semibold text-ink">
          {copied ? (
            <>
              <Check className="size-3.5 text-prism-cyan-600" strokeWidth={2.5} aria-hidden />
              Copied to clipboard
            </>
          ) : (
            "Copy claim link"
          )}
        </span>
        <span className="mt-0.5 block">
          Claim it later, in another browser, or send it to a team member.
        </span>
        {origin && projectId ? (
          <code className="mt-2.5 block cursor-text select-all break-all rounded-md border border-black/[0.06] bg-cool-grey px-2 py-1.5 font-mono text-[11px] leading-snug text-ink selection:bg-prism-cyan-200">
            {claimUrl}
          </code>
        ) : null}
      </div>
      <span role="status" className="sr-only">
        {copied ? "Claim link copied" : ""}
      </span>
    </div>
  );
}

export function Navbar() {
  const pathname = usePathname();
  const { timeRemaining, handleClaimDatabase, isLoading, projectId } = useDropContext();

  if (pathname.startsWith("/web")) {
    const live = Boolean(timeRemaining && timeRemaining > 0);
    // prisma.io's header layout: the logo, and the one action at the right.
    // It keeps the marketing type (Inter) on purpose; the workspace below it
    // uses Console's DM Sans / DM Mono (app/web/workspace.module.css).
    // The countdown lives in the workspace bar (app/web/WebLayoutClient.tsx).
    return (
      <nav className="w-full">
        <div className={`${DOCKED} gap-4`}>
          <Logo />
          {isLoading ? null : live ? (
            <ClaimSplitButton projectId={projectId} onClaim={() => handleClaimDatabase()} />
          ) : (
            <span className="text-sm font-medium text-muted-foreground">Database claimed</span>
          )}
        </div>
      </nav>
    );
  }

  // The home page gets prisma.io's header (components/header.tsx on the
  // site), at the same sizes: docked inside the hero panel at the top of the
  // page, then detaching into a floating pill from the first scroll. The
  // header is sticky with zero height, so the hero tucks underneath it.
  if (pathname === "/") return <HomeHeader />;

  return (
    <nav className="relative z-10 w-full">
      <div className={DOCKED}>
        <NavContent />
      </div>
    </nav>
  );
}

function HomeHeader() {
  const [floating, setFloating] = useState(false);

  useEffect(() => {
    const onScroll = () => setFloating(window.scrollY > 24);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <header className="sticky top-0 z-50 flow-root h-0 w-full">
      {/* One element morphs between the two states; every property is
          transitioned so the change is smooth in both directions. */}
      <div
        className={`mx-auto flex items-center justify-between rounded-full border transition-all duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
          floating
            ? "mt-3 h-14 max-w-[calc(100%-1.5rem)] border-black/[0.06] bg-white/85 px-5 shadow-[0_1px_2px_rgba(21,21,21,0.04),0_8px_24px_-8px_rgba(21,21,21,0.16)] backdrop-blur-md sm:max-w-5xl"
            : `${DOCKED_BOX} bg-white/0 shadow-[0_1px_2px_rgba(21,21,21,0),0_8px_24px_-8px_rgba(21,21,21,0)] backdrop-blur-0`
        }`}
      >
        <NavContent home />
      </div>
    </header>
  );
}

// The site's navbar buttons (its ui/button at the default size: a 36px pill,
// 14px semibold): Log in is the ghost variant with the spectrum sweeping
// through its text on hover, the sign-up CTA the solid ink pill that grows
// 4% on hover. On the home page the CTA is a grey outline labelled "Sign
// up", so "Create a database" stays the one solid button and the header
// doesn't compete with it (the database itself needs no account).
const NAV_BUTTON =
  "relative inline-flex h-9 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold outline-none transition-all focus-visible:ring-[3px] focus-visible:ring-ink/50";

function NavContent({ home = false }: { home?: boolean }) {
  return (
    <>
      <Logo />

      <div className="flex items-center gap-3">
        <a
          target="_blank"
          rel="noopener noreferrer"
          href="https://console.prisma.io/login?utm_campaign=create_db&utm_source=create_db_web"
          className={`${NAV_BUTTON} spectrum-ink-text max-sm:hidden`}
        >
          Log in
        </a>
        <a
          target="_blank"
          rel="noopener noreferrer"
          href="https://console.prisma.io/sign-up?utm_campaign=create_db&utm_source=create_db_web"
          className={`${NAV_BUTTON} ${
            home
              ? "border border-black/20 bg-white/50 text-ink backdrop-blur-sm"
              : "bg-ink text-paper"
          } hover:scale-[1.04] motion-reduce:hover:scale-100`}
        >
          {home ? "Sign up" : "Get Started"}
        </a>
      </div>
    </>
  );
}
