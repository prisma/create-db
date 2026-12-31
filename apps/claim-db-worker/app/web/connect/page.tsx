"use client";

import { ArrowRight, Check, Copy, Eye, EyeOff, KeyRound } from "lucide-react";
import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { sendAnalyticsEvent } from "@/lib/analytics-client";
import { useDatabase } from "../DatabaseContext";
import styles from "../workspace.module.css";
import { KeepNote, WEB_CONNECTION_COPIED_EVENT } from "./KeepNote";

// The connect tab: the connection string first, because every visitor needs
// it, then the setup for their stack. Styled like a Prisma Console page (see
// ../studio-theme.ts): a compact title, then one card per job with a mono
// label in its header. Prisma ORM is the default; "Any
// Postgres client" covers everyone else (psql, node-postgres).

const MASK = "••••••••";

/** Hides the user and password, keeping the scheme, host and options. */
const maskCredentials = (url: string) => url.replace(/^([a-z+]+:\/\/)[^@/]+@/i, `$1${MASK}@`);

const PLACEHOLDER = "<your-connection-string>";

type Setup = "prisma" | "client";

type Step = {
  title: string;
  description?: React.ReactNode;
  blocks: { code: string; label: string }[];
};

const Code = ({ children }: { children: React.ReactNode }) => (
  <code className="text-[0.92em] text-(--studio-ink)">{children}</code>
);

const ENV_BLOCK = { label: ".env", code: `DATABASE_URL="${PLACEHOLDER}"` };

// Every block names what it is (a terminal, a file, a language), so every
// block has the same header: that name on the left, Copy on the right.
const STEPS: Record<Setup, Step[]> = {
  prisma: [
    {
      title: "Install Prisma",
      blocks: [
        {
          label: "Terminal",
          code: `npm pkg set type=module
npm install @prisma/orm-postgres dotenv
npm install prisma @prisma/cli-engine @types/node --save-dev`,
        },
      ],
    },
    {
      title: "Initialize Prisma and add your connection string",
      blocks: [
        {
          label: "Terminal",
          code: "npx prisma orm init --target postgres --authoring psl --skip-install",
        },
        ENV_BLOCK,
      ],
    },
    {
      title: "Pull the schema from your database",
      blocks: [
        {
          label: "Terminal",
          code: `npx prisma contract infer
npx prisma contract emit`,
        },
      ],
    },
    {
      title: "Start querying",
      description: (
        <>
          Import the client from <Code>src/prisma/db.ts</Code>.
        </>
      ),
      blocks: [
        {
          label: "TypeScript",
          code: `import { db } from "./src/prisma/db";

// Each model in your schema is on db.orm.public, for example:
const users = await db.orm.public.User.all();`,
        },
      ],
    },
  ],
  client: [
    {
      title: "Add your connection string",
      blocks: [ENV_BLOCK],
    },
    {
      title: "Connect with psql",
      blocks: [{ label: "Terminal", code: `psql "${PLACEHOLDER}"` }],
    },
    {
      title: "Or query from Node.js with node-postgres",
      blocks: [
        { label: "Terminal", code: "npm install pg" },
        {
          label: "JavaScript",
          code: `import pg from "pg";

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

const { rows } = await client.query("select now()");`,
        },
      ],
    },
  ],
};

const SETUPS: { id: Setup; label: string; short: string }[] = [
  { id: "prisma", label: "Prisma ORM", short: "Prisma ORM" },
  { id: "client", label: "Any Postgres client", short: "Any client" },
];

type CopyState = "idle" | "copied" | "manual";

const noopSubscribe = () => () => {};

const shortcut = () =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent)
    ? "⌘C"
    : "Ctrl+C";

/**
 * One copy behaviour for the whole page: "Copied" for 2 s on success. If the
 * browser blocks the clipboard, the text is revealed (when masked) and
 * selected in place, and the button says which keys to press, for 4 s.
 */
function useCopy() {
  const [state, setState] = useState<CopyState>("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const show = (next: CopyState, ms: number) => {
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), ms);
  };

  const copy = async (
    text: string,
    target: () => HTMLElement | null,
    reveal?: () => void
  ) => {
    try {
      await navigator.clipboard.writeText(text);
      show("copied", 2000);
    } catch {
      reveal?.();
      // Select once the revealed text has rendered.
      requestAnimationFrame(() => {
        const el = target();
        const selection = window.getSelection();
        if (!el || !selection) return;
        const range = document.createRange();
        range.selectNodeContents(el);
        selection.removeAllRanges();
        selection.addRange(range);
      });
      show("manual", 4000);
    }
  };

  return { state, copy };
}

/** The copy shortcut for the visitor's OS. The server can't know it, so it
 *  renders "Ctrl+C" and the browser corrects it after hydration. */
function useShortcut() {
  return useSyncExternalStore(noopSubscribe, shortcut, () => "Ctrl+C");
}

/** The page's one copy button, in two sizes: the card's primary action and
 *  the small one in each code block's header. Each size has a fixed width
 *  that fits "Copied", with the icon and label centred together, so the
 *  button never changes size and the icon stays the same distance from the
 *  word in both states. */
function CopyButton({
  state,
  name,
  onClick,
  disabled,
  variant,
}: {
  state: CopyState;
  /** What it copies, for its accessible name. */
  name: string;
  onClick: () => void;
  disabled?: boolean;
  variant: "primary" | "header";
}) {
  const keys = useShortcut();
  const label = state === "copied" ? "Copied" : "Copy";
  const look =
    variant === "primary"
      ? "h-9 w-[6.75rem] flex-1 gap-1.5 rounded-md bg-(--studio-primary) px-3.5 text-sm text-(--studio-primary-fg) hover:bg-(--studio-primary-hover) pointer-coarse:h-11 sm:flex-none"
      : `h-7 w-[4.75rem] gap-1 rounded-[4px] px-2 text-xs pointer-coarse:h-11 pointer-coarse:px-3 ${
          state === "idle"
            ? "text-(--studio-muted-fg) hover:bg-white hover:text-(--studio-ink)"
            : "bg-white text-(--studio-ink)"
        }`;
  return (
    <>
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={state === "copied" ? `Copied: ${name}` : `Copy: ${name}`}
        className={`flex shrink-0 items-center justify-center font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--studio-primary) disabled:opacity-50 ${look}`}
      >
        {state === "copied" ? (
          <Check className={variant === "primary" ? "size-4" : "size-3.5"} strokeWidth={2.5} aria-hidden />
        ) : (
          <Copy className={variant === "primary" ? "size-4" : "size-3.5"} aria-hidden />
        )}
        {label}
      </button>
      <span role="status" className="sr-only">
        {state === "copied" ? `Copied: ${name}` : state === "manual" ? `Selected. Press ${keys} to copy.` : ""}
      </span>
    </>
  );
}

const TOKENS =
  /(\/\/[^\n]*)|("(?:[^"\\\n]|\\.)*")|\b(import|from|const|let|await|async|new|return|export|function)\b|([{}()[\];.,=])/g;

/**
 * Light, palette-only highlighting: a "$" prompt before each terminal command
 * (not selectable, never copied), the key of an .env line, and keywords,
 * strings and comments in code. Anything it doesn't recognise stays plain.
 */
function highlight(code: string, kind: string): React.ReactNode {
  if (kind === "Terminal") {
    return code.split("\n").map((line, i) => (
      <React.Fragment key={i}>
        {i > 0 ? "\n" : null}
        <span className={styles.prompt} aria-hidden>
          ${" "}
        </span>
        {line}
      </React.Fragment>
    ));
  }
  if (kind === ".env") {
    return code.split("\n").map((line, i) => {
      const m = /^([A-Z0-9_]+)(=)(.*)$/.exec(line);
      return (
        <React.Fragment key={i}>
          {i > 0 ? "\n" : null}
          {m ? (
            <>
              <span className={styles.tokKeyword}>{m[1]}</span>
              <span className={styles.tokPunct}>{m[2]}</span>
              <span className={styles.tokString}>{m[3]}</span>
            </>
          ) : (
            line
          )}
        </React.Fragment>
      );
    });
  }
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const m of code.matchAll(TOKENS)) {
    const at = m.index ?? 0;
    if (at > last) out.push(code.slice(last, at));
    const cls = m[1]
      ? styles.tokComment
      : m[2]
        ? styles.tokString
        : m[3]
          ? styles.tokKeyword
          : styles.tokPunct;
    out.push(
      <span key={at} className={cls}>
        {m[0]}
      </span>
    );
    last = at + m[0].length;
  }
  out.push(code.slice(last));
  return out;
}

function CodeBlock({
  code,
  label,
  name,
  connectionString,
  revealed,
  onReveal,
  onCopySecret,
}: {
  code: string;
  label: string;
  /** What the copy button copies, for its accessible name. */
  name: string;
  connectionString: string;
  revealed: boolean;
  onReveal: () => void;
  /** Called when the copied text holds the connection string. */
  onCopySecret: () => void;
}) {
  const { state, copy } = useCopy();
  const keys = useShortcut();
  const codeRef = useRef<HTMLElement>(null);
  const hasSecret = code.includes(PLACEHOLDER);
  // What's on screen hides the credentials until "Show"; the copy always
  // carries the real string, so the block works without revealing it.
  const shown = code.replace(
    PLACEHOLDER,
    revealed ? connectionString : maskCredentials(connectionString)
  );
  const real = code.replace(PLACEHOLDER, connectionString);

  return (
    <div className="min-w-0 overflow-hidden rounded-md border border-(--studio-border) bg-(--studio-canvas)">
      <div className="flex items-center justify-between gap-3 border-b border-(--studio-border) py-1 pl-3 pr-1">
        {/* If the clipboard is blocked, the text below is selected and the
            label says what to press, instead of the button growing. */}
        <span
          className={`font-mono text-xs ${state === "manual" ? "text-(--studio-ink)" : "text-(--studio-muted-fg)"}`}
        >
          {state === "manual" ? `Selected. Press ${keys} to copy` : label}
        </span>
        <CopyButton
          variant="header"
          state={state}
          name={name}
          onClick={() => {
            copy(real, () => codeRef.current, hasSecret && !revealed ? onReveal : undefined);
            if (hasSecret) onCopySecret();
          }}
        />
      </div>
      <pre className="overflow-x-auto px-3 py-2.5 text-[13px] leading-relaxed">
        <code ref={codeRef} className="whitespace-pre text-(--studio-ink)">
          {highlight(shown, label)}
        </code>
      </pre>
    </div>
  );
}

function SetupSwitch({ value, onChange }: { value: Setup; onChange: (next: Setup) => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);

  const onKeyDown = (event: React.KeyboardEvent, index: number) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const next = (index + (event.key === "ArrowRight" ? 1 : -1) + SETUPS.length) % SETUPS.length;
    onChange(SETUPS[next].id);
    refs.current[next]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label="How you connect"
      className="flex w-full rounded-md border border-(--studio-border) bg-(--studio-canvas) p-0.5 sm:inline-flex sm:w-auto"
    >
      {SETUPS.map((setup, i) => {
        const active = setup.id === value;
        return (
          <button
            key={setup.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`setup-tab-${setup.id}`}
            aria-selected={active}
            aria-controls="setup-panel"
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(setup.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={`flex-1 whitespace-nowrap rounded-[4px] px-2.5 py-1 text-[13px] pointer-coarse:min-h-11 font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-(--studio-primary) sm:flex-none ${
              active
                ? "bg-white text-(--studio-ink) shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
                : "text-(--studio-muted-fg) hover:text-(--studio-ink)"
            }`}
          >
            <span className="sm:hidden">{setup.short}</span>
            <span className="hidden sm:inline">{setup.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Eases its height to its content's, so swapping the setup's steps (four for
 * Prisma ORM, three for any client) doesn't make the page jump. The content
 * itself fades in. Instant under reduced motion.
 */
function SmoothHeight({ children }: { children: React.ReactNode }) {
  const inner = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>();
  useEffect(() => {
    const el = inner.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setHeight(entry.contentRect.height));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <div
      className="overflow-hidden transition-[height] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
      style={{ height }}
    >
      <div ref={inner}>{children}</div>
    </div>
  );
}

/** Console's card, the one container on this page: a header row (a mono
 *  label or a control on the left, a note on the right) over a hairline, then
 *  the body. Every card's content shares the same inner edges. */
function Card({
  id,
  label,
  start,
  aside,
  children,
}: {
  id?: string;
  label?: string;
  /** A control in place of the label, e.g. the setup switch. */
  start?: React.ReactNode;
  aside?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="relative rounded-xl bg-white shadow-[0_0_0_1px_var(--studio-border),0_1px_2px_rgba(0,0,0,0.04)]"
    >
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-(--studio-border) px-4 py-2">
        {start ?? (
          <h2 id={id} className={styles.label}>
            {label}
          </h2>
        )}
        {aside}
      </div>
      <div className="p-4">{children}</div>
    </section>
  );
}

export default function ConnectPage() {
  const { dbInfo } = useDatabase();
  const [revealed, setRevealed] = useState(false);
  const [setup, setSetup] = useState<Setup>("prisma");
  const { state: copyState, copy } = useCopy();
  const keys = useShortcut();
  const valueRef = useRef<HTMLElement>(null);

  const connectionString = dbInfo.directConnectionString;
  const ready = Boolean(connectionString);
  const steps = STEPS[setup];
  const reveal = () => setRevealed(true);

  // The block the string was last copied from: the note is shown there, where
  // the visitor is looking. Counted once per visit to the page.
  const [copiedFrom, setCopiedFrom] = useState<string>();
  const onCopySecret = (from: string) => {
    if (!copiedFrom && dbInfo.projectId) {
      void sendAnalyticsEvent(WEB_CONNECTION_COPIED_EVENT, { "project-id": dbInfo.projectId });
    }
    setCopiedFrom(from);
  };
  const switchRef = useRef<HTMLDivElement>(null);

  // Switching setups changes the steps card's height. Left to itself, the
  // browser's scroll anchoring keeps something below the card in place and
  // the switch you just pressed slides away. Instead, the switch is pinned:
  // for as long as the height eases, the page scrolls by however far the
  // switch moved, so it stays under the pointer and the content below moves.
  const switchSetup = (next: Setup) => {
    if (next === setup) return;
    const anchor = switchRef.current;
    const top0 = anchor?.getBoundingClientRect().top;
    const root = document.documentElement;
    root.style.overflowAnchor = "none";
    setSetup(next);
    const start = performance.now();
    const keep = () => {
      if (anchor && top0 !== undefined) {
        const drift = anchor.getBoundingClientRect().top - top0;
        if (Math.abs(drift) > 0.5) window.scrollBy(0, drift);
      }
      if (performance.now() - start < 450) requestAnimationFrame(keep);
      else root.style.overflowAnchor = "";
    };
    requestAnimationFrame(keep);
  };

  return (
    <div className="relative flex h-full min-h-[calc(100vh-200px)] flex-col overflow-hidden rounded-xl border border-(--studio-border) bg-(--studio-panel) p-4 text-(--studio-fg) shadow-[0_1px_2px_rgba(0,0,0,0.05)] sm:p-8 lg:px-10">
      {/* Console's faint spectral wash in the panel's corner. */}
      <div
        aria-hidden
        className="pointer-events-none absolute bottom-0 right-0 h-2/3 w-2/3"
        style={{
          background: [
            "radial-gradient(40% 50% at 80% 100%, color-mix(in srgb, var(--color-prism-cyan-400) 12%, transparent), transparent 70%)",
            "radial-gradient(40% 50% at 96% 78%, color-mix(in srgb, var(--color-prism-red-500) 10%, transparent), transparent 70%)",
            "radial-gradient(40% 50% at 62% 100%, color-mix(in srgb, var(--color-prism-yellow-300) 12%, transparent), transparent 70%)",
          ].join(","),
        }}
      />

      <div className="relative">
        <h1 className="text-xl leading-7 text-(--studio-ink)">Connect to your database</h1>
        <p className="mt-1 text-sm text-(--studio-muted-fg)">
          Put the connection string in your app&apos;s <Code>.env</Code> as{" "}
          <Code>DATABASE_URL</Code>. It works with any Postgres client or ORM.
        </p>
      </div>

      {/* One rhythm for both sections: title, 4px, its line of text, 16px,
          its card; 40px between sections and before the docs row. */}
      <div className="relative mt-4">
        <Card
          id="connection-string"
          label="Connection string"
          aside={
            <span className="flex items-center gap-1.5 text-xs text-(--studio-muted-fg)">
              <KeyRound className="size-3.5 text-prism-yellow-600" aria-hidden />
              Treat it like a password
            </span>
          }
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="flex min-h-9 min-w-0 flex-1 items-center rounded-md border border-(--studio-border) bg-(--studio-canvas) px-3 py-2">
              <code
                ref={valueRef}
                id="connection-string-value"
                className={`block min-w-0 flex-1 text-[13px] leading-5 text-(--studio-ink) ${revealed ? `overflow-x-auto whitespace-nowrap ${styles.thinScroll}` : "truncate"}`}
              >
                {ready ? (
                  revealed ? (
                    connectionString
                  ) : (
                    <>
                      {maskCredentials(connectionString)}
                      <span className="sr-only"> (user and password hidden)</span>
                    </>
                  )
                ) : (
                  <>
                    {/* A quiet placeholder the shape of the string. */}
                    <span
                      aria-hidden
                      className="block h-3 w-[min(26rem,85%)] animate-pulse rounded-full bg-(--studio-sidebar-active) motion-reduce:animate-none"
                    />
                    <span className="sr-only">Loading connection string</span>
                  </>
                )}
              </code>
            </div>
            <div className="flex shrink-0 gap-2">
              <button
                type="button"
                onClick={() => setRevealed((r) => !r)}
                disabled={!ready}
                // One pattern: the label says what the button will do next
                // (Show or Hide), so it carries no pressed state as well.
                aria-label={revealed ? "Hide connection string" : "Show connection string"}
                aria-controls="connection-string-value"
                className="flex h-9 items-center justify-center gap-1.5 rounded-md border border-(--studio-border) bg-white px-3 pointer-coarse:h-11 text-sm font-medium text-(--studio-ink) transition-colors hover:bg-(--studio-muted) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--studio-primary) disabled:opacity-50"
              >
                {revealed ? (
                  <EyeOff className="size-4" aria-hidden />
                ) : (
                  <Eye className="size-4" aria-hidden />
                )}
                {revealed ? "Hide" : "Show"}
              </button>
              <CopyButton
                variant="primary"
                state={copyState}
                name="connection string"
                disabled={!ready}
                onClick={() => {
                  copy(connectionString, () => valueRef.current, reveal);
                  onCopySecret("connection-string");
                }}
              />
            </div>
          </div>
          <p className="mt-2.5 text-xs leading-relaxed text-(--studio-muted-fg)">
            {copyState === "manual" ? (
              <span className="text-(--studio-ink)">
                Selected. Press {keys} to copy it.
              </span>
            ) : (
              <>
                Anyone with it can read and change your data. Keep it in <Code>.env</Code> and
                out of git.
              </>
            )}
          </p>
          {copiedFrom === "connection-string" ? <KeepNote /> : null}
        </Card>
      </div>

      {/* A section of its own, titled like the page heading above it. Its
          card has the same anatomy as the one above: here the header holds
          the setup switch. */}
      <section aria-labelledby="setup" className="relative mt-10">
        <h2 id="setup" className="text-xl leading-7 text-(--studio-ink)">
          Set up your app
        </h2>
        <p className="mt-1 text-sm text-(--studio-muted-fg)">
          Pick how you connect, then copy each step.
        </p>

        <div className="mt-4">
          <Card
            start={
              <div ref={switchRef} className="w-full sm:w-auto">
                <SetupSwitch value={setup} onChange={switchSetup} />
              </div>
            }
            aside={<span className={`${styles.label} max-sm:hidden`}>{steps.length} steps</span>}
          >
            <SmoothHeight>
            <ol
              key={setup}
              id="setup-panel"
              role="tabpanel"
              aria-labelledby={`setup-tab-${setup}`}
              className={styles.fadeIn}
            >
              {steps.map((step, i) => (
                <li
                  key={`${setup}-${step.title}`}
                  className="border-t border-(--studio-border) py-4 first:border-t-0 first:pt-0 last:pb-0"
                >
                  <h3 className="flex gap-3 text-sm leading-5 text-(--studio-ink)">
                    <code aria-hidden className="w-5 shrink-0 text-xs leading-5 text-(--studio-muted-fg)">
                      {String(i + 1).padStart(2, "0")}
                    </code>
                    <span className="sr-only">Step {i + 1}: </span>
                    {step.title}
                  </h3>
                  {step.description ? (
                    <p className="mt-1 pl-8 text-[13px] text-(--studio-muted-fg)">
                      {step.description}
                    </p>
                  ) : null}
                  {/* Code runs the card's full width, on the same edges as
                      the connection string above. */}
                  <div className="mt-2.5 space-y-2">
                    {step.blocks.map((block) => (
                      <React.Fragment key={block.code}>
                        <CodeBlock
                          code={block.code}
                          label={block.label}
                          // Each copy button names its step; where a step has
                          // more than one block, also which one.
                          name={
                            step.blocks.length > 1 ? `${step.title} (${block.label})` : step.title
                          }
                          connectionString={connectionString}
                          revealed={revealed}
                          onReveal={reveal}
                          onCopySecret={() => onCopySecret(`${setup}:${block.code}`)}
                        />
                        {copiedFrom === `${setup}:${block.code}` ? <KeepNote /> : null}
                      </React.Fragment>
                    ))}
                  </div>
                </li>
              ))}
            </ol>
            </SmoothHeight>
          </Card>
        </div>
      </section>

      <div className="relative mt-auto flex flex-wrap items-center justify-between gap-x-4 gap-y-1 pt-10">
        <p className="text-pretty text-[13px] text-(--studio-muted-fg)">
          Drivers, frameworks and connection options are in the docs.
        </p>
        <a
          href="https://www.prisma.io/docs/postgres"
          target="_blank"
          rel="noopener noreferrer"
          className="group flex items-center gap-1.5 rounded-sm text-sm font-medium text-(--studio-ink) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--studio-primary)"
        >
          Read the Prisma Postgres docs
          <ArrowRight
            className="size-4 transition-transform duration-300 group-hover:translate-x-1 motion-reduce:transition-none"
            aria-hidden
          />
        </a>
      </div>
    </div>
  );
}
