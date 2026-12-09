"use client";

import React, { useRef, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import type { OnMount } from "@monaco-editor/react";
import type { editor as MonacoEditor } from "monaco-editor";
import Modal from "@/components/Modal";
import { PrismButtonOutline } from "@/components/brand/PrismButton";
import { useDatabase } from "../DatabaseContext";
import { formatPrismaSchema } from "@/lib/prismaSchemaEditor/prismaSchemaUtils";
import {
  createPrismaLanguageConfig,
  createPrismaTheme,
  createCompletionProvider,
  createHoverProvider,
  createFormattingProvider,
  createEditorActions,
} from "@/lib/prismaSchemaEditor/monacoConfig";
import {
  formatSchema,
  pushSchema,
  pullSchema,
  forcePushSchema,
} from "@/lib/prismaSchemaEditor/schemaApi";
import { DEFAULT_PRISMA_SCHEMA, EXAMPLE_PRISMA_SCHEMA } from "@/lib/prismaSchemaEditor/defaultSchema";
import { PRISMA_EDITOR_OPTIONS } from "@/lib/prismaSchemaEditor/editorOptions";
import InitOverlay from "@/components/prismaSchemaEditor/InitOverlay";
import {
  ArrowDownToLine,
  ArrowUpToLine,
  BookOpen,
  Braces,
  CircleAlert,
  LoaderCircle,
  X,
} from "lucide-react";
import styles from "../workspace.module.css";

const Editor = dynamic(() => import("@monaco-editor/react"), {
  ssr: false,
  loading: () => null,
});

type Output = {
  kind: "idle" | "busy" | "ok" | "error";
  text: string;
  details?: string;
};

const IDLE_OUTPUT: Output = {
  kind: "idle",
  text: "Edit the schema, then push it to create the tables.",
};

// [^\S\n] is "spaces, not newlines", so a match never starts on a blank line.
const MIN_EDITOR_HEIGHT = 420;

const MODEL_PATTERN = /^[^\S\n]*(model|enum|view)\s+\w+/m;

/** "2 models, 7 fields": a quick count for the output line. */
function describeSchema(schema: string) {
  const models = schema.match(/^[^\S\n]*model\s+\w+/gm)?.length ?? 0;
  const blocks = schema.match(/^[^\S\n]*model\s+\w+\s*\{[\s\S]*?^[^\S\n]*\}/gm) ?? [];
  const fields = blocks.reduce(
    (count, block) =>
      count +
      block
        .split("\n")
        .slice(1, -1)
        .filter((line) => /^\s*\w+\s+\w/.test(line) && !/^\s*\/\//.test(line)).length,
    0
  );
  return `${models} ${models === 1 ? "model" : "models"}, ${fields} ${fields === 1 ? "field" : "fields"}.`;
}

export default function SchemaPage() {
  const { dbInfo } = useDatabase();
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const [isFormatting, setIsFormatting] = useState(false);
  const [isPushing, setIsPushing] = useState(false);
  const [isMounted, setIsMounted] = useState(false);
  const [completionDisposable, setCompletionDisposable] = useState<{
    dispose: () => void;
  } | null>(null);
  // The last thing that happened, shown in the output line under the editor
  // instead of toasts, a spinner swap and an error modal.
  const [output, setOutput] = useState<Output>(IDLE_OUTPUT);
  const [editorHeight, setEditorHeight] = useState(MIN_EDITOR_HEIGHT);
  // The schema as last pushed or pulled, to tell whether the editor is in sync.
  const [syncedSchema, setSyncedSchema] = useState<string | null>(null);
  const [showForceResetModal, setShowForceResetModal] = useState(false);
  const [pendingSchema, setPendingSchema] = useState<string>("");
  const [dataLoss, setDataLoss] = useState<string[]>([]);
  const [isPulling, setIsPulling] = useState(false);
  // The editor only renders on the client, so reading the saved schema up
  // front can't make the server and client markup differ.
  const [schemaContent, setSchemaContent] = useState<string>(() => {
    try {
      const saved =
        typeof window !== "undefined"
          ? sessionStorage.getItem("schema-content")
          : null;
      if (saved) return saved;
    } catch {}
    return DEFAULT_PRISMA_SCHEMA;
  });

  useEffect(() => {
    const id = setTimeout(() => {
      try {
        if (typeof window !== "undefined") {
          sessionStorage.setItem("schema-content", schemaContent);
        }
      } catch {}
    }, 300);
    return () => clearTimeout(id);
  }, [schemaContent]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setIsMounted(true);
    }, 750);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    return () => {
      completionDisposable?.dispose();
    };
  }, [completionDisposable]);

  const handleEditorDidMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;

    // The editor is as tall as the schema (never shorter than MIN), so only
    // the page scrolls, not a window inside it.
    const fit = () => setEditorHeight(Math.max(MIN_EDITOR_HEIGHT, editor.getContentHeight()));
    editor.onDidContentSizeChange(fit);
    fit();

    createPrismaLanguageConfig(monaco);
    createPrismaTheme(monaco);
    monaco.editor.setTheme("prisma-light");

    const completionProvider = createCompletionProvider(monaco);
    const hoverProvider = createHoverProvider(monaco);
    const formattingProvider = createFormattingProvider(
      monaco,
      formatPrismaSchema
    );

    setCompletionDisposable({
      dispose: () => {
        completionProvider.dispose();
        hoverProvider.dispose();
        formattingProvider.dispose();
      },
    });

    createEditorActions(monaco, editor, handleFormat);
  };

  const busy = isPushing || isPulling;
  const hasConnection = Boolean(dbInfo.connectionString);

  // The editor stays on screen during a push or pull, read-only.
  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly: busy });
  }, [busy]);

  const fail = (action: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    // The API prefixes its own "Push failed:"; the output line already says so.
    const details = message.replace(/^\w+ failed:\s*/i, "");
    setOutput({ kind: "error", text: `${action} failed`, details });
  };

  const setEditorValue = (value: string) => {
    setSchemaContent(value);
    editorRef.current?.setValue(value);
  };

  const handleFormat = async () => {
    if (!editorRef.current) return;

    setIsFormatting(true);

    try {
      const formattedSchema = await formatSchema(editorRef.current.getValue());
      setEditorValue(formattedSchema);
      setOutput({ kind: "ok", text: `Formatted. ${describeSchema(formattedSchema)}` });
    } catch (error) {
      fail("Format", error);
    } finally {
      setIsFormatting(false);
    }
  };

  const handlePushToDb = async () => {
    if (!hasConnection) {
      setOutput({ kind: "error", text: "No connection string available" });
      return;
    }

    setIsPushing(true);
    setOutput({ kind: "busy", text: "Pushing the schema to your database..." });

    try {
      const currentValue = editorRef.current?.getValue() || schemaContent;
      const result = await pushSchema(currentValue, dbInfo.connectionString);

      if (result.requiresForceReset) {
        setPendingSchema(currentValue);
        setDataLoss(result.dataLoss ?? []);
        setShowForceResetModal(true);
        setOutput({ kind: "idle", text: "Push paused: it would delete data. Confirm or cancel." });
        return;
      }

      setSyncedSchema(currentValue);
      setOutput({ kind: "ok", text: `Pushed. ${describeSchema(currentValue)}` });
    } catch (error) {
      fail("Push", error);
    } finally {
      setIsPushing(false);
    }
  };

  const handlePullFromDb = async () => {
    if (!hasConnection) return;

    setIsPulling(true);
    setOutput({ kind: "busy", text: "Pulling the schema from your database..." });

    try {
      const result = await pullSchema(dbInfo.connectionString);

      if (result.schema) {
        setEditorValue(result.schema);
        setSyncedSchema(result.schema);
        setOutput({
          kind: "ok",
          text: result.isEmpty
            ? "Pulled. The database has no tables yet."
            : `Pulled. ${describeSchema(result.schema)}`,
        });
      } else {
        setOutput({ kind: "error", text: "Pull returned no schema" });
      }
    } catch (error) {
      fail("Pull", error);
    } finally {
      setIsPulling(false);
    }
  };

  const handleForceReset = async () => {
    if (!dbInfo.connectionString || !pendingSchema) return;

    setIsPushing(true);
    setOutput({ kind: "busy", text: "Pushing the schema to your database..." });

    try {
      const result = await forcePushSchema(
        pendingSchema,
        dbInfo.connectionString,
        dataLoss
      );
      if (result.requiresForceReset) {
        // The database changed since the user confirmed; show the new list.
        setDataLoss(result.dataLoss ?? []);
        setOutput({ kind: "idle", text: "Push paused: it would delete data. Confirm or cancel." });
        return;
      }
      setSyncedSchema(pendingSchema);
      setOutput({ kind: "ok", text: `Pushed. ${describeSchema(pendingSchema)}` });
      setShowForceResetModal(false);
      setPendingSchema("");
    } catch (error) {
      setShowForceResetModal(false);
      fail("Push", error);
    } finally {
      setIsPushing(false);
    }
  };

  const hasModels = MODEL_PATTERN.test(schemaContent);
  const status: { label: string; tone: "warn" | "ok" | "muted" } = busy
    ? { label: isPushing ? "Pushing" : "Pulling", tone: "muted" }
    : syncedSchema !== null && syncedSchema === schemaContent
      ? { label: "In sync", tone: "ok" }
      : !hasModels
        ? { label: "No models yet", tone: "muted" }
        : { label: "Not pushed", tone: "warn" };

  const toolbarButton =
    "flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--studio-primary) disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:h-11";

  return (
    <div className="flex min-h-[calc(100vh-200px)] flex-col rounded-xl border border-(--studio-border) bg-(--studio-panel) p-4 text-(--studio-fg) shadow-[0_1px_2px_rgba(0,0,0,0.05)] sm:p-8 lg:px-10">
      <div>
        <h1 className="text-xl leading-7 text-(--studio-ink)">Design your schema</h1>
        <p className="mt-1 text-sm text-(--studio-muted-fg)">
          Write Prisma models, then push them to create the tables. Pull replaces the editor
          with what&apos;s in the database.
        </p>
      </div>

      {/* One card, Console's anatomy: a header with the file and its state
          and the actions in order of weight (Format, Pull, Push), the
          editor, and an output line for whatever just happened. */}
      <section
        aria-label="schema.prisma"
        className="mt-4 flex flex-col rounded-xl bg-white shadow-[0_0_0_1px_var(--studio-border),0_1px_2px_rgba(0,0,0,0.04)]"
      >
        {/* Sticky, so Push stays in reach on a long schema. */}
        <div className="sticky top-0 z-10 flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-t-xl border-b border-(--studio-border) bg-white py-2 pl-4 pr-2">
          <div className="flex items-center gap-3">
            <code className="text-[13px] text-(--studio-ink)">schema.prisma</code>
            <span
              className={`inline-flex h-6 items-center gap-1.5 rounded-full px-2 text-xs ${
                status.tone === "ok"
                  ? "bg-prism-cyan-50 text-prism-cyan-800"
                  : status.tone === "warn"
                    ? "bg-prism-yellow-50 text-prism-yellow-800"
                    : "bg-(--studio-sidebar-active) text-(--studio-muted-fg)"
              }`}
            >
              {busy ? (
                <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
              ) : (
                <span aria-hidden className="size-1.5 rounded-full bg-current" />
              )}
              {status.label}
            </span>
          </div>
          <div className="flex w-full gap-1.5 sm:w-auto">
            <button
              type="button"
              onClick={handleFormat}
              disabled={isFormatting || busy || !isMounted}
              title="Format the schema (Shift+Alt+F)"
              className={`${toolbarButton} text-(--studio-muted-fg) hover:bg-(--studio-muted) hover:text-(--studio-ink)`}
            >
              <Braces className="size-4" aria-hidden />
              Format
            </button>
            <button
              type="button"
              onClick={handlePullFromDb}
              disabled={busy || !hasConnection || !isMounted}
              title="Replace the editor with the database's schema (prisma db pull)"
              className={`${toolbarButton} flex-1 border border-(--studio-border) bg-white text-(--studio-ink) hover:bg-(--studio-muted) sm:flex-none`}
            >
              <ArrowDownToLine className="size-4" aria-hidden />
              <span className="sm:hidden">Pull</span>
              <span className="max-sm:hidden">Pull from database</span>
            </button>
            <button
              type="button"
              onClick={handlePushToDb}
              disabled={busy || !hasConnection || !isMounted || !hasModels}
              title="Create or change tables to match this schema (prisma db push)"
              className={`${toolbarButton} flex-1 bg-(--studio-primary) text-(--studio-primary-fg) hover:bg-(--studio-primary-hover) sm:flex-none`}
            >
              <ArrowUpToLine className="size-4" aria-hidden />
              <span className="sm:hidden">Push</span>
              <span className="max-sm:hidden">Push to database</span>
            </button>
          </div>
        </div>

        {/* No models yet: say so, and offer a starting point. */}
        {!hasModels && isMounted ? (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-(--studio-border) bg-(--studio-canvas) px-4 py-2.5">
            <p className="text-[13px] text-(--studio-muted-fg)">
              <span className="font-medium text-(--studio-ink)">No models yet.</span> Write one
              below, or start from an example you can edit before pushing.
            </p>
            {/* Wraps: side by side, the two are wider than a phone. */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setEditorValue(EXAMPLE_PRISMA_SCHEMA);
                  setOutput({ kind: "ok", text: `Inserted an example. ${describeSchema(EXAMPLE_PRISMA_SCHEMA)}` });
                }}
                className={`${toolbarButton} h-7 border border-(--studio-border) bg-white text-[13px] text-(--studio-ink) hover:bg-(--studio-muted)`}
              >
                Insert example: User and Post
              </button>
              <a
                href="https://www.prisma.io/docs/orm/prisma-schema/data-model/models"
                target="_blank"
                rel="noopener noreferrer"
                className={`${toolbarButton} h-7 text-[13px] text-(--studio-muted-fg) hover:bg-(--studio-muted) hover:text-(--studio-ink)`}
              >
                <BookOpen className="size-3.5" aria-hidden />
                Schema reference
              </a>
            </div>
          </div>
        ) : null}

        <div className="relative" style={{ height: editorHeight }}>
          <Editor
            language="prisma"
            value={schemaContent}
            onChange={(newValue) => setSchemaContent(newValue || "")}
            onMount={handleEditorDidMount}
            theme="prisma-light"
            options={PRISMA_EDITOR_OPTIONS}
          />
          {!isMounted && <InitOverlay />}
        </div>

        {/* The output line: the last result, or a push error with Prisma's
            own explanation (often the line it's on). */}
        <div className="sticky bottom-0 z-10 rounded-b-xl border-t border-(--studio-border) bg-(--studio-canvas)">
          <div role="status" className="flex min-h-9 items-center gap-2.5 px-4 py-1.5 text-xs">
            <span className={styles.label}>Output</span>
            {output.kind === "busy" ? (
              <LoaderCircle className="size-3.5 animate-spin text-(--studio-muted-fg) motion-reduce:animate-none" aria-hidden />
            ) : output.kind === "ok" ? (
              <span aria-hidden className="text-prism-cyan-700">
                ✓
              </span>
            ) : output.kind === "error" ? (
              <CircleAlert className="size-3.5 text-prism-red-600" aria-hidden />
            ) : null}
            <span
              className={`min-w-0 flex-1 truncate font-mono ${
                output.kind === "error" ? "text-prism-red-700" : "text-(--studio-muted-fg)"
              }`}
            >
              {output.text}
            </span>
            {output.kind === "error" ? (
              <button
                type="button"
                onClick={() => setOutput(IDLE_OUTPUT)}
                aria-label="Dismiss the error"
                className="flex size-6 items-center justify-center rounded-md text-(--studio-muted-fg) hover:bg-(--studio-sidebar-active) hover:text-(--studio-ink) pointer-coarse:size-11"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            ) : (
              <span className="font-mono text-(--studio-muted-fg) max-sm:hidden">
                Push runs prisma db push
              </span>
            )}
          </div>
          {output.kind === "error" && output.details ? (
            <pre className="max-h-40 overflow-auto border-t border-(--studio-border) px-4 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-prism-red-800">
              {output.details}
            </pre>
          ) : null}
        </div>
      </section>

      <Modal
        isOpen={showForceResetModal}
        onClose={() => {
          setShowForceResetModal(false);
          setPendingSchema("");
        }}
        title="Confirm Data Loss"
      >
        <div className="text-muted-foreground mb-6">
          Pushing this schema deletes the data stored in:
        </div>
        <div className="bg-prism-red-50 p-4 rounded-xl border border-prism-red-200 mb-6">
          <ul className="text-sm text-prism-red-800 font-mono list-disc pl-5">
            {dataLoss.map((subject) => (
              <li key={subject}>{subject}</li>
            ))}
          </ul>
          <p className="text-sm text-prism-red-800 mt-3">
            Everything else is kept. This action cannot be undone.
          </p>
        </div>
        <div className="flex gap-3 justify-end">
          <PrismButtonOutline
            size="sm"
            onClick={() => {
              setShowForceResetModal(false);
              setPendingSchema("");
            }}
          >
            Cancel
          </PrismButtonOutline>
          <button
            onClick={handleForceReset}
            disabled={isPushing}
            className="rounded-full bg-prism-red-600 px-4 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-prism-red-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isPushing ? "Pushing..." : "Delete and Push"}
          </button>
        </div>
      </Modal>
    </div>
  );
}
