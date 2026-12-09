"use client";

import React, { useState, useEffect, useSyncExternalStore, Suspense } from "react";
import { useRouter, usePathname } from "next/navigation";
import { useDropContext } from "../contexts/DropContext";
import { customToast } from "@/lib/custom-toast";
import Modal from "@/components/Modal";
import { Check, Code, Copy, Database, Eye, RotateCcw } from "lucide-react";
import LoadingScreen from "@/components/LoadingScreen";
import { LoadingMark, Mascot } from "@/components/brand/Brand";
import { PrismButton, PrismButtonOutline } from "@/components/brand/PrismButton";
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
    handleClaimDatabase,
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

  if (!loading && (timeRemaining === 0 || timeRemaining === null)) {
    return (
      <div className="mx-auto w-full max-w-7xl px-2 py-8 sm:px-8 sm:py-12">
        <div className="mb-4 flex h-[calc(100vh-200px)] w-full flex-col items-center justify-center rounded-2xl border border-border bg-paper p-4 text-center">
          <Mascot expression="sad" alt="Prismo, the Prisma mascot, looking sad" className="mb-6 w-28" />
          <p className="max-w-[44ch] px-4 text-lg text-muted-foreground">
            Your temporary database has expired or has been claimed. Please create a new one.
          </p>
          <div className="mt-8">
            <PrismButton onClick={confirmCreateNewDatabase}>Create new database</PrismButton>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <div
        className={`w-full max-w-7xl mx-auto px-2 sm:px-8 py-8 sm:py-12 ${styles.workspace}`}
        style={STUDIO_THEME}
      >
        {/* Claim is the page's main action. From lg it sits in the site
            navbar; below lg it gets its own row here. */}
        <div className="mb-3 flex lg:hidden md:justify-end">
          <PrismButton size="sm" fullWidth className="flex-1 md:w-auto md:flex-none" onClick={handleClaimDatabase}>
            Claim database
          </PrismButton>
        </div>

        {/* The workspace, framed like Prisma Console: the grey-blue canvas
            carries the navigation, and each tab's content is a panel inside
            it. The row keeps three kinds of control visibly apart: the tabs
            (navigation), the claim link (a link you copy) and New database
            (an action, confirmed in a dialog). */}
        <div className="flex min-h-[calc(100vh-280px)] flex-col rounded-xl border border-(--studio-border) bg-(--studio-canvas) p-1.5 sm:p-2">
          <div className="flex flex-col gap-1.5 pb-1.5 sm:pb-2 lg:flex-row lg:items-center lg:justify-between lg:gap-4">
            <nav aria-label="Database tools" className="flex gap-1">
              <TabHeader activeTab={currentTab} onTabChange={handleTabChange} tabName="connect" label="Connect" icon="database" />
              <TabHeader activeTab={currentTab} onTabChange={handleTabChange} tabName="schema" label="Schema" icon="code" />
              <TabHeader activeTab={currentTab} onTabChange={handleTabChange} tabName="studio" label="Studio" icon="eye" />
            </nav>

            <div className="flex min-w-0 items-center gap-1.5">
              <ClaimLink projectId={dbInfo.projectId} />
              <button
                type="button"
                onClick={handleCreateNewDatabase}
                title="Delete this database and start again with a new one"
                className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-(--studio-border) bg-white px-2.5 text-sm font-medium text-(--studio-ink) transition-colors hover:bg-(--studio-muted) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--studio-primary)"
              >
                <RotateCcw className="size-3.5" aria-hidden />
                <span className="max-sm:sr-only">New database</span>
              </button>
            </div>
          </div>

          {loading ? (
            <div className="w-full h-[calc(100vh-200px)] mx-auto overflow-hidden rounded-xl border border-(--studio-border) bg-white">
              <LoadingScreen />
            </div>
          ) : (
            <div
              className={`w-full ${pathname.includes("/connect") ? "" : "h-[calc(100vh-200px)]"}`}
            >
              {children}
            </div>
          )}
        </div>
      </div>

      <Modal
        isOpen={showNewDbConfirm}
        onClose={() => setShowNewDbConfirm(false)}
        title="Create New Database?"
      >
        <p className="text-muted-foreground mb-6">
          This will delete your current database and create a new one. Your
          current connection strings and data will be lost.
        </p>
        <div className="flex flex-col sm:flex-row gap-3 justify-end">
          <PrismButtonOutline size="sm" onClick={() => setShowNewDbConfirm(false)}>
            Cancel
          </PrismButtonOutline>
          <PrismButton size="sm" onClick={confirmCreateNewDatabase}>
            Create new database
          </PrismButton>
        </div>
      </Modal>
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
      className={`flex h-8 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-md px-3 text-sm transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--studio-primary) lg:flex-none ${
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

const noopSubscribe = () => () => {};

// The claim link, shown as what it is: a link with a copy button. Anyone who
// opens it can claim this database into their Prisma account.
const ClaimLink = ({ projectId }: { projectId: string }) => {
  // The origin is only known in the browser; the server renders "".
  const origin = useSyncExternalStore(
    noopSubscribe,
    () => window.location.origin,
    () => ""
  );
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  const url = `${origin}/claim?projectID=${projectId}`;
  const shown = url.replace(/^https?:\/\//, "");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      customToast("error", "Couldn't copy the claim link.");
    }
  };

  return (
    <div className="flex h-8 min-w-0 flex-1 items-center overflow-hidden rounded-md border border-(--studio-border) bg-white lg:w-[22rem] lg:flex-none">
      <span className={`${styles.label} shrink-0 border-r border-(--studio-border) px-2.5`}>
        Claim link
      </span>
      <code className="min-w-0 flex-1 truncate px-2.5 text-xs text-(--studio-muted-fg)" title={url}>
        {origin ? shown : "Loading..."}
      </code>
      <button
        type="button"
        onClick={copy}
        disabled={!origin || !projectId}
        aria-label={copied ? "Claim link copied" : "Copy claim link"}
        title="Copy the link. Opening it claims this database into a Prisma account."
        className={`flex h-full shrink-0 items-center gap-1.5 border-l border-(--studio-border) px-2.5 text-sm font-medium transition-colors hover:bg-(--studio-muted) focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--studio-primary) disabled:opacity-50 ${
          copied ? "text-(--studio-ink)" : "text-(--studio-muted-fg) hover:text-(--studio-ink)"
        }`}
      >
        {copied ? <Check className="size-3.5" strokeWidth={2.5} aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        <span className="max-sm:sr-only">{copied ? "Copied" : "Copy"}</span>
      </button>
      <span role="status" className="sr-only">
        {copied ? "Claim link copied" : ""}
      </span>
    </div>
  );
};

const WebLayout = ({ children }: WebLayoutProps) => {
  return (
    <DatabaseProvider>
      <Suspense
        fallback={
          <div className="w-full max-w-7xl mx-auto px-2 sm:px-8 pb-8 sm:pb-16">
            <div className="mb-4 flex min-h-[calc(100vh-280px)] w-full flex-col items-center justify-center rounded-2xl border border-border bg-paper p-4">
              <LoadingMark label="Loading..." />
            </div>
          </div>
        }
      >
        <WebLayoutContent>{children}</WebLayoutContent>
      </Suspense>
    </DatabaseProvider>
  );
};

export default WebLayout;
