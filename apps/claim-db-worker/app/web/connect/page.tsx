"use client";

import { ArrowRight, Check, Copy, Eye, EyeOff, KeyRound } from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import { useDatabase } from "../DatabaseContext";
import { customToast } from "@/lib/custom-toast";
import styles from "../workspace.module.css";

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
  blocks: { code: string; label?: string }[];
};

const Code = ({ children }: { children: React.ReactNode }) => (
  <code className="text-[0.92em] text-(--studio-ink)">{children}</code>
);

const ENV_BLOCK = { label: ".env", code: `DATABASE_URL="${PLACEHOLDER}"` };

const STEPS: Record<Setup, Step[]> = {
  prisma: [
    {
      title: "Install Prisma",
      blocks: [
        {
          code: `npm pkg set type=module
npm install @prisma/orm-postgres dotenv
npm install prisma @prisma/cli-engine @types/node --save-dev`,
        },
      ],
    },
    {
      title: "Initialize Prisma and add your connection string",
      blocks: [
        { code: "npx prisma orm init --target postgres --authoring psl --skip-install" },
        ENV_BLOCK,
      ],
    },
    {
      title: "Pull the schema from your database",
      blocks: [
        {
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
      blocks: [{ code: `psql "${PLACEHOLDER}"` }],
    },
    {
      title: "Or query from Node.js with node-postgres",
      blocks: [
        { code: "npm install pg" },
        {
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

/** Copies text; on success flips `copied` for 2 s. */
function useCopy() {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      customToast("error", "Couldn't copy. Show the string and copy it by hand.");
    }
  };

  return { copied, copy };
}

function CodeBlock({
  code,
  label,
  connectionString,
  revealed,
}: {
  code: string;
  label?: string;
  connectionString: string;
  revealed: boolean;
}) {
  const { copied, copy } = useCopy();
  // What's on screen hides the credentials until "Show"; the copy always
  // carries the real string, so the block works without revealing it.
  const shown = code.replace(
    PLACEHOLDER,
    revealed ? connectionString : maskCredentials(connectionString)
  );
  const real = code.replace(PLACEHOLDER, connectionString);

  return (
    <div className="min-w-0 rounded-md border border-(--studio-border) bg-(--studio-canvas)">
      {label ? (
        <div className="border-b border-(--studio-border) px-3 py-1 text-xs text-(--studio-muted-fg)">
          <code>{label}</code>
        </div>
      ) : null}
      {/* The button sits in its own column, so long lines scroll beside it
          rather than under it. */}
      <div className="flex items-start">
        <pre className="min-w-0 flex-1 overflow-x-auto py-2.5 pl-3 pr-2 text-[13px] leading-relaxed">
          <code className="whitespace-pre text-(--studio-ink)">{shown}</code>
        </pre>
        <button
          type="button"
          onClick={() => copy(real)}
          aria-label={copied ? "Copied" : "Copy"}
          title={copied ? "Copied" : "Copy"}
          className={`m-1.5 flex size-7 shrink-0 items-center justify-center rounded-md border bg-white transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--studio-primary) ${
            copied
              ? "border-(--studio-primary) text-(--studio-ink)"
              : "border-(--studio-border) text-(--studio-muted-fg) hover:text-(--studio-ink)"
          }`}
        >
          {copied ? (
            <Check className="size-3.5" strokeWidth={2.5} aria-hidden />
          ) : (
            <Copy className="size-3.5" aria-hidden />
          )}
        </button>
      </div>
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
            className={`flex-1 whitespace-nowrap rounded-[4px] px-2.5 py-1 text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-(--studio-primary) sm:flex-none ${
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

/** Console's card: a header row with a mono label (and an optional control
 *  on the right) over a hairline, then the body. */
function Card({
  id,
  label,
  aside,
  children,
}: {
  id: string;
  label: string;
  aside?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="relative rounded-xl bg-white shadow-[0_0_0_1px_var(--studio-border),0_1px_2px_rgba(0,0,0,0.04)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-(--studio-border) px-4 py-2.5">
        <h2 id={id} className={styles.label}>
          {label}
        </h2>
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
  const { copied, copy } = useCopy();

  const connectionString = dbInfo.directConnectionString;
  const ready = Boolean(connectionString);
  const steps = STEPS[setup];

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

      <div className="relative mt-6 space-y-4">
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
            <div className="min-w-0 flex-1 rounded-md border border-(--studio-border) bg-(--studio-canvas) px-3 py-2">
              <code
                aria-label={revealed ? "Connection string" : "Connection string, user and password hidden"}
                className={`block text-[13px] leading-5 text-(--studio-ink) ${revealed ? "break-all" : "truncate"}`}
              >
                {ready
                  ? revealed
                    ? connectionString
                    : maskCredentials(connectionString)
                  : "Loading connection string..."}
              </code>
            </div>
            <div className="flex shrink-0 gap-2">
              <button
                type="button"
                onClick={() => setRevealed((r) => !r)}
                disabled={!ready}
                aria-pressed={revealed}
                className="flex h-9 items-center justify-center gap-1.5 rounded-md border border-(--studio-border) bg-white px-3 text-sm font-medium text-(--studio-ink) transition-colors hover:bg-(--studio-muted) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--studio-primary) disabled:opacity-50"
              >
                {revealed ? (
                  <EyeOff className="size-4" aria-hidden />
                ) : (
                  <Eye className="size-4" aria-hidden />
                )}
                {revealed ? "Hide" : "Show"}
              </button>
              <button
                type="button"
                onClick={() => copy(connectionString)}
                disabled={!ready}
                className="flex h-9 min-w-[6rem] flex-1 items-center justify-center gap-1.5 rounded-md bg-(--studio-primary) px-3.5 text-sm font-medium text-(--studio-primary-fg) transition-colors hover:bg-(--studio-primary-hover) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--studio-primary) disabled:opacity-50 sm:flex-none"
              >
                {copied ? (
                  <Check className="size-4" strokeWidth={2.5} aria-hidden />
                ) : (
                  <Copy className="size-4" aria-hidden />
                )}
                {copied ? "Copied" : "Copy"}
              </button>
              <span role="status" className="sr-only">
                {copied ? "Connection string copied" : ""}
              </span>
            </div>
          </div>
          <p className="mt-2.5 text-xs leading-relaxed text-(--studio-muted-fg)">
            Anyone with it can read and change your data. Keep it in <Code>.env</Code> and out of
            git.
          </p>
        </Card>

        <Card
          id="setup"
          label="Set up your app"
          aside={<SetupSwitch value={setup} onChange={setSetup} />}
        >
          <ol id="setup-panel" role="tabpanel" aria-labelledby={`setup-tab-${setup}`}>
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
                {/* Code is indented under the title from sm up; on phones it
                    takes the full width. */}
                <div className="min-w-0 sm:pl-8">
                  {step.description ? (
                    <p className="mt-1 pl-8 text-[13px] text-(--studio-muted-fg) sm:pl-0">
                      {step.description}
                    </p>
                  ) : null}
                  <div className="mt-2.5 space-y-2">
                    {step.blocks.map((block) => (
                      <CodeBlock
                        key={block.code}
                        code={block.code}
                        label={block.label}
                        connectionString={connectionString}
                        revealed={revealed}
                      />
                    ))}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </Card>
      </div>

      <div className="relative mt-auto flex flex-wrap items-center justify-between gap-x-4 gap-y-1 pt-6">
        <p className="text-[13px] text-(--studio-muted-fg)">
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
