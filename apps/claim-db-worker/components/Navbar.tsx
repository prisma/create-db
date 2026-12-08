"use client";

import Image from "next/image";
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useDropContext } from "../app/contexts/DropContext";
import { PrismButton } from "@/components/brand/PrismButton";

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

function formatRemaining(timeRemaining: number) {
  const hours = Math.floor(timeRemaining / 3600);
  const minutes = Math.floor((timeRemaining % 3600) / 60);
  const seconds = timeRemaining % 60;
  return `${hours.toString().padStart(2, "0")}h ${minutes.toString().padStart(2, "0")}m ${seconds.toString().padStart(2, "0")}s remaining`;
}

export function Navbar() {
  const pathname = usePathname();
  const { timeRemaining, handleClaimDatabase, isLoading } = useDropContext();

  if (pathname.startsWith("/web")) {
    const live = Boolean(timeRemaining && timeRemaining > 0);
    return (
      <nav className="flex h-[72px] w-full items-center border-b border-border bg-white">
        <div className="mx-auto flex w-full max-w-7xl items-center justify-between gap-4 px-4 sm:px-8">
          <Logo />
          <div className="flex min-w-0 items-center justify-center">
            {live ? (
              <div className="flex items-center gap-3">
                <span className="flex items-center gap-2 whitespace-nowrap font-mono text-sm font-semibold text-ink">
                  <span
                    aria-hidden
                    className="size-2 rounded-full bg-prism-yellow-300 animate-pulse motion-reduce:animate-none"
                  />
                  {formatRemaining(timeRemaining!)}
                </span>
                <p className="hidden text-sm text-muted-foreground xl:block">
                  Deleted after 72 hours unless claimed.{" "}
                  <strong className="font-semibold text-foreground">
                    Do not store sensitive data.
                  </strong>
                </p>
              </div>
            ) : !isLoading ? (
              <span className="flex items-center gap-2 text-sm font-semibold text-foreground/70">
                <span aria-hidden className="size-2 rounded-full bg-prism-cyan-400" />
                Database claimed
              </span>
            ) : null}
          </div>
          <div className="hidden w-40 justify-end lg:flex">
            {!isLoading && live && (
              <PrismButton size="sm" onClick={handleClaimDatabase}>
                Claim database
              </PrismButton>
            )}
          </div>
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
    <nav className="relative z-10 flex h-[72px] w-full items-center">
      <div className="mx-auto flex w-full max-w-7xl items-center justify-between px-4 sm:px-8">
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
            : "mt-5 h-16 max-w-[96rem] border-transparent bg-white/0 px-10 shadow-[0_1px_2px_rgba(21,21,21,0),0_8px_24px_-8px_rgba(21,21,21,0)] backdrop-blur-0 sm:mt-7 sm:h-[4.5rem] sm:px-16 lg:px-12 xl:px-16"
        }`}
      >
        <NavContent />
      </div>
    </header>
  );
}

// The site's navbar buttons (its ui/button at the default size: a 36px pill,
// 14px semibold): Log in is the ghost variant with the spectrum sweeping
// through its text on hover, the sign-up CTA the solid ink pill that grows
// 4% on hover.
const NAV_BUTTON =
  "relative inline-flex h-9 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold outline-none transition-all focus-visible:ring-[3px] focus-visible:ring-ink/50";

function NavContent() {
  return (
    <>
      <Logo />

      <div className="flex items-center gap-3">
        {/* In the slot of the site's search button: a 44px round icon button. */}
        <a
          target="_blank"
          rel="noopener noreferrer"
          href="https://github.com/prisma"
          aria-label="Prisma on GitHub"
          className="hidden size-11 items-center justify-center rounded-full transition-colors hover:bg-black/[0.04] sm:inline-flex"
        >
          <Image src="/github.svg" alt="" width={20} height={20} />
        </a>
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
          className={`${NAV_BUTTON} bg-ink text-paper hover:scale-[1.04] motion-reduce:hover:scale-100`}
        >
          Get Started
        </a>
      </div>
    </>
  );
}
