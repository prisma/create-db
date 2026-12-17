"use client";

import React, { useState, useEffect, Suspense } from "react";
import { useRouter, usePathname } from "next/navigation";
import { useDropContext } from "../contexts/DropContext";
import Modal from "@/components/Modal";
import { Code, Database, Eye, RotateCcw } from "lucide-react";
import LoadingScreen from "@/components/LoadingScreen";
import { Mascot } from "@/components/brand/Brand";
import { button } from "./buttons";
import { DatabaseProvider, useDatabase } from "./DatabaseContext";
import { STUDIO_THEME } from "./studio-theme";
import styles from "./workspace.module.css";

interface WebLayoutProps {
  children: React.ReactNode;
}

const WebLayoutContent = ({ children }: WebLayoutProps) => {
  const [showNewDbConfirm, setShowNewDbConfirm] = useState(false);
  const { dbInfo, loading, clearDatabase } = useDatabase();
  const {
    setTimeRemaining,
    setProjectId,
    timeRemaining,
  } = useDropContext();
  const router = useRouter();
  const pathname = usePathname();

  const currentTab = pathname.split("/").pop() || "connect";

  useEffect(() => {
    if (dbInfo.projectId) {
      setProjectId(dbInfo.projectId);
    }
  }, [dbInfo.projectId, setProjectId]);

  useEffect(() => {
    if (!loading && dbInfo.expirationTime) {
      const calculateTimeRemaining = () => {
        const now = Date.now();
        const timeRemainingMs = dbInfo.expirationTime! - now;
        if (timeRemainingMs <= 0) {
          setTimeRemaining(0);
          clearDatabase();
          return;
        }

        setTimeRemaining(Math.floor(timeRemainingMs / 1000));
      };

      calculateTimeRemaining();
      const timer = setInterval(calculateTimeRemaining, 1000);
      return () => clearInterval(timer);
    }
  }, [loading, dbInfo.expirationTime, setTimeRemaining, clearDatabase]);

  const handleCreateNewDatabase = () => {
    setShowNewDbConfirm(true);
  };

  const confirmCreateNewDatabase = () => {
    clearDatabase();
    window.location.reload();
  };

  const handleTabChange = (tab: string) => {
    router.push(`/web/${tab}`);
  };

  // A countdown that hasn't been computed yet (null while the database has an
  // expiration time) is not expired: treating it as expired showed the
  // "expired" screen for a moment on every load.
  const expired =
    timeRemaining === 0 || (timeRemaining === null && !dbInfo.expirationTime);

  if (!loading && expired) {
    return (
      <div
        className={`mx-auto w-full max-w-[96rem] px-2 py-8 sm:px-[65px] sm:py-12 lg:px-[49px] xl:px-[65px] ${styles.workspace}`}
        style={STUDIO_THEME}
      >
        <div className="mb-4 flex h-[calc(100vh-200px)] w-full flex-col items-center justify-center rounded-xl border border-(--studio-border) bg-(--studio-panel) p-4 text-center shadow-[0_1px_2px_rgba(0,0,0,0.05)]">
          <Mascot expression="sad" alt="Prismo, the Prisma mascot, looking sad" className="mb-6 w-28" />
          <p className="max-w-[44ch] px-4 text-base text-(--studio-muted-fg)">
            Your temporary database has expired or has been claimed. Please create a new one.
          </p>
          <div className="mt-8">
            <button type="button" onClick={confirmCreateNewDatabase} className={button.primary}>
              Create new database
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <div
        className={`w-full max-w-[96rem] mx-auto px-2 sm:px-[65px] lg:px-[49px] xl:px-[65px] py-8 sm:py-12 ${styles.workspace}`}
        style={STUDIO_THEME}
      >
        {/* The workspace, framed like Prisma Console: the grey-blue canvas
            carries the navigation, and each tab's content is a panel inside
            it. The bar holds the tabs (navigation) on the left; the
            database's status and New database (an action, confirmed in a
            dialog) on the right. Claim and its link are in the site navbar. */}
        <div className="flex min-h-[calc(100vh-280px)] flex-col rounded-xl border border-(--studio-border) bg-(--studio-canvas) p-1.5 sm:p-2">
          <div className="flex flex-col gap-1.5 pb-1.5 sm:pb-2 lg:flex-row lg:items-center lg:justify-between lg:gap-4">
            <nav aria-label="Database tools" className="flex gap-1">
              <TabHeader activeTab={currentTab} onTabChange={handleTabChange} tabName="connect" label="Connect" icon="database" />
              <TabHeader activeTab={currentTab} onTabChange={handleTabChange} tabName="schema" label="Schema" icon="code" />
              <TabHeader activeTab={currentTab} onTabChange={handleTabChange} tabName="studio" label="Studio" icon="eye" />
            </nav>

            <div className="flex min-w-0 items-center justify-between gap-4 lg:justify-end lg:gap-6">
              <DatabaseStatus secondsLeft={timeRemaining} expiresAt={dbInfo.expirationTime} />
              <button
                type="button"
                onClick={handleCreateNewDatabase}
                title="Delete this database and start again with a new one"
                className={`${button.secondary} shrink-0 pointer-coarse:min-w-11`}
              >
                <RotateCcw className="size-3.5" aria-hidden />
                <span className="max-sm:sr-only">New database</span>
              </button>
            </div>
          </div>

          {loading ? (
            <div className="w-full h-[calc(100vh-200px)] mx-auto">
              <LoadingScreen />
            </div>
          ) : (
            <div
              // Only Studio needs a fixed height (it scrolls inside itself);
              // Connect and Schema grow with their content.
              className={`w-full ${pathname.includes("/studio") ? "h-[calc(100vh-200px)]" : ""}`}
            >
              {children}
            </div>
          )}
        </div>
      </div>

      {/* The dialog is outside the workspace's element, so it gets the theme itself. */}
      <div className={styles.workspace} style={STUDIO_THEME}>
        <Modal
          isOpen={showNewDbConfirm}
          onClose={() => setShowNewDbConfirm(false)}
          title="Start a new database?"
        >
          <p className="mb-6 text-sm text-(--studio-muted-fg)">
            You lose this database, its data and its connection strings, and get a new
            empty one. This cannot be undone.
          </p>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={() => setShowNewDbConfirm(false)}
              className={button.secondary}
            >
              Cancel
            </button>
            <button type="button" onClick={confirmCreateNewDatabase} className={button.primary}>
              Create new database
            </button>
          </div>
        </Modal>
      </div>
    </>
  );
};

interface TabHeaderProps {
  activeTab: string;
  onTabChange: (tab: string) => void;
  tabName: string;
  label: string;
  icon: "database" | "code" | "eye";
}

const TAB_ICONS = { database: Database, code: Code, eye: Eye };

// Console's navigation item: muted text on the canvas, the selected one
// filled (--studio-sidebar-active) in ink.
const TabHeader = ({ activeTab, onTabChange, tabName, label, icon }: TabHeaderProps) => {
  const isActive = activeTab === tabName;
  const Icon = TAB_ICONS[icon];

  return (
    <button
      type="button"
      className={`flex h-8 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-md px-3 text-sm pointer-coarse:h-11 transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--studio-primary) lg:flex-none ${
        isActive
          ? "bg-(--studio-sidebar-active) font-medium text-(--studio-ink)"
          : "text-(--studio-muted-fg) hover:bg-(--studio-sidebar-active)/60 hover:text-(--studio-ink)"
      }`}
      aria-current={isActive ? "page" : undefined}
      onClick={() => onTabChange(tabName)}
    >
      <Icon className="size-4 shrink-0" aria-hidden />
      {label}
    </button>
  );
};

/** "71h 49m", for the tooltip. */
function formatLeft(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${minutes.toString().padStart(2, "0")}m`;
}

/** The ticking countdown, split into parts so each digit can roll on its own. */
function countdownParts(seconds: number) {
  const pad = (n: number) => n.toString().padStart(2, "0");
  return [
    { value: String(Math.floor(seconds / 3600)), unit: "h" },
    { value: pad(Math.floor((seconds % 3600) / 60)), unit: "m" },
    { value: pad(seconds % 60), unit: "s" },
  ];
}

// A small clock whose hand sweeps steadily round. The angle keeps
// growing as the time left shrinks, so the hand never swings back at 60.
const TickingClock = ({ secondsLeft }: { secondsLeft: number }) => (
  <svg aria-hidden viewBox="0 0 14 14" className="size-3.5 shrink-0 text-(--studio-ink)">
    <circle cx="7" cy="7" r="6" fill="none" stroke="currentColor" strokeWidth="1.4" />
    <line
      x1="7"
      y1="7"
      x2="7"
      y2="3.2"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      className={styles.clockHand}
      style={{ transform: `rotate(${-secondsLeft * 6}deg)` }}
    />
    <circle cx="7" cy="7" r="1" fill="var(--color-prism-yellow-400)" />
  </svg>
);

// Each digit is keyed by its value, so only a digit that changes remounts
// and fades up into place.
const RollingNumber = ({ value }: { value: string }) => (
  <span className="inline-flex overflow-hidden tabular-nums">
    {value.split("").map((digit, i) => (
      <span key={`${value.length - i}-${digit}`} className={styles.digit}>
        {digit}
      </span>
    ))}
  </span>
);

// The database's status: a plan-style "Temporary" badge, then "Deleted in"
// with a ticking clock and the live countdown in a flat grey pill. Details (the exact
// deletion time, and not storing sensitive data) are in its tooltip and,
// for screen readers, in a hidden sentence that doesn't tick.
const DatabaseStatus = ({
  secondsLeft,
  expiresAt,
}: {
  secondsLeft: number | null;
  expiresAt: number | null;
}) => {
  if (!secondsLeft || secondsLeft <= 0) return null;
  const when = expiresAt
    ? new Intl.DateTimeFormat("en-GB", {
        weekday: "short",
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      }).format(expiresAt)
    : null;
  const detail = `Temporary database. Deleted in ${formatLeft(secondsLeft)}${
    when ? ` (${when})` : ""
  } unless you claim it. Don't store sensitive data in it.`;

  return (
    <span title={detail} className="flex min-w-0 items-center gap-3 px-1 whitespace-nowrap sm:gap-5">
      <span className="sr-only">{detail}</span>
      {/* The plan-style badge, as Console marks a workspace's plan. */}
      <span
        aria-hidden
        className={`${styles.label} rounded-[4px] border border-prism-yellow-200 bg-prism-yellow-50 px-1.5 leading-[18px] text-prism-yellow-800! max-sm:hidden`}
      >
        Temporary
      </span>
      <span aria-hidden className="flex items-center gap-2.5 text-[13px] text-(--studio-muted-fg)">
        <TickingClock secondsLeft={secondsLeft} />
        Deleted in
        {/* A value, not a control: a flat grey pill with no border or shadow,
            so it doesn't read as a button beside New database. */}
        <span className="ml-0.5 inline-flex h-7 items-center gap-2.5 rounded-md bg-(--studio-sidebar-active) px-3 font-mono text-[13px] text-(--studio-ink)">
          {countdownParts(secondsLeft).map((part) => (
            <span key={part.unit} className="inline-flex items-baseline">
              <RollingNumber value={part.value} />
              <span className="ml-0.5 text-(--studio-muted-fg)">{part.unit}</span>
            </span>
          ))}
        </span>
      </span>
    </span>
  );
};

const WebLayout = ({ children }: WebLayoutProps) => {
  return (
    // The provider sits inside the boundary so it hydrates together with the
    // content. Outside it, the provider hydrated first and its effect set
    // `loading` to false before the content hydrated, so the content's first
    // client render differed from the server's (a hydration error).
    <Suspense
      fallback={
        <div
          className={`w-full max-w-[96rem] mx-auto px-2 sm:px-[65px] lg:px-[49px] xl:px-[65px] py-8 sm:py-12 ${styles.workspace}`}
          style={STUDIO_THEME}
        >
          <div className="flex min-h-[calc(100vh-280px)] flex-col rounded-xl border border-(--studio-border) bg-(--studio-canvas) p-1.5 sm:p-2">
            <LoadingScreen label="Loading..." />
          </div>
        </div>
      }
    >
      <DatabaseProvider>
        <WebLayoutContent>{children}</WebLayoutContent>
      </DatabaseProvider>
    </Suspense>
  );
};

export default WebLayout;
