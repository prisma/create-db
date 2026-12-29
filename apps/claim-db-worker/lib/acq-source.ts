/**
 * The visitor's source from prisma.io: links from prisma.io into this site
 * carry `acq_source` (last touch) and `first_acq_source` (first touch), the
 * value the prisma.io site classified from the visitor's campaign tags and
 * referrer. This site keeps them in localStorage, records them on its web
 * events and passes them to sign-in on a claim, where the Console reads the
 * same two parameters (prisma/pdp-control-plane#6206).
 *
 * A visitor who lands here without those parameters, straight from a search
 * engine, an AI assistant or another site, gets the source this page's own
 * referrer host or ad click id names (lib/referrer-source.ts). A parameter
 * from prisma.io always wins over it.
 *
 * Only the fixed list below passes, and never `direct` or `unknown`: those
 * mean "no touch", and the Console classifies a missing value itself. Keep
 * the list in step with SOURCE_VALUES in prisma/web packages/ui/src/lib/source.ts.
 */
import { landingSource } from "./referrer-source";

export const SOURCE_VALUES = [
  "chatgpt",
  "claude",
  "gemini",
  "perplexity",
  "copilot",
  "grok",
  "other_ai",
  "google",
  "bing",
  "other_search",
  "social",
  "dev_tool",
  "vercel",
  "other",
] as const;

/** utm_medium of a claim link that create-db made: the CLI, the MCP server, the HTTP API. */
const TOOL_UTM_MEDIUMS = new Set(["cli", "mcp", "api"]);

export type AcqSource = (typeof SOURCE_VALUES)[number];

export const SOURCE_PARAM = "acq_source";
export const FIRST_SOURCE_PARAM = "first_acq_source";
export const ACQ_SOURCE_STORAGE_KEY = "create_db:acq_source";

export interface AcqSourceTouches {
  first?: AcqSource;
  last?: AcqSource;
}

/** A value from the fixed list, else `undefined`. */
export function parseAcqSource(value: unknown): AcqSource | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return (SOURCE_VALUES as readonly string[]).includes(normalized)
    ? (normalized as AcqSource)
    : undefined;
}

/**
 * Merges the touches on a landing URL into what is stored: the stored first
 * touch wins, the newest last touch wins. A landing with only one of the two
 * params fills the other from it. A landing with neither uses the source its
 * own referrer or ad click id names, if any.
 */
export function mergeAcqSource(
  stored: AcqSourceTouches,
  params: URLSearchParams,
  referrer?: string | null
): AcqSourceTouches {
  const forwardedLast = parseAcqSource(params.get(SOURCE_PARAM));
  const forwardedFirst = parseAcqSource(params.get(FIRST_SOURCE_PARAM));
  const fromTool = TOOL_UTM_MEDIUMS.has(
    params.get("utm_medium")?.trim().toLowerCase() ?? ""
  );
  // A claim link of the CLI, the MCP server or the HTTP API is a touch of its
  // own: that tool, not an earlier visit to this site, brought the visitor. It
  // moves the last touch to dev_tool so an old stored source is not forwarded
  // on this claim's sign-in.
  const own =
    forwardedLast || forwardedFirst
      ? undefined
      : fromTool
        ? "dev_tool"
        : landingSource(params, referrer);
  const last = forwardedLast ?? own;
  const first = forwardedFirst ?? last;
  return {
    first: stored.first ?? first,
    last: last ?? first ?? stored.last,
  };
}

function readStored(): AcqSourceTouches {
  try {
    const raw = window.localStorage.getItem(ACQ_SOURCE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      first: parseAcqSource(parsed.first),
      last: parseAcqSource(parsed.last),
    };
  } catch {
    return {};
  }
}

/**
 * Records the touches on this page's URL (or, without them, its referrer),
 * if any, and returns what is known.
 * Safe to call on every page view.
 */
export function rememberAcqSource(
  search: string,
  referrer?: string | null
): AcqSourceTouches {
  if (typeof window === "undefined") return {};
  const stored = readStored();
  const next = mergeAcqSource(stored, new URLSearchParams(search), referrer);
  if (next.first !== stored.first || next.last !== stored.last) {
    try {
      window.localStorage.setItem(ACQ_SOURCE_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Storage can be unavailable; this page view still reports the touch.
    }
  }
  return next;
}

/** What is stored, for events and the claim sign-in. */
export function readAcqSource(): AcqSourceTouches {
  if (typeof window === "undefined") return {};
  return readStored();
}

/** Event properties for the touches; empty when there are none. */
export function acqSourceProperties(source: AcqSourceTouches) {
  return {
    ...(source.last ? { "acq-source": source.last } : {}),
    ...(source.first ? { "first-acq-source": source.first } : {}),
  };
}
