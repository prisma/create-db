import type { AcqSource } from "./acq-source";

/**
 * The source a visitor who landed here straight from another site came from,
 * read from the page's own `document.referrer` and ad click ids. Used only
 * when the landing URL carries no `acq_source` from prisma.io.
 *
 * Only the host of the referrer is read, and only a value from the fixed list
 * leaves this file: never a referrer URL, path or query string. Our own
 * domains name no source, so a hop from prisma.io, auth.prisma.io or this
 * site changes nothing.
 *
 * Campaign tags count only when they name an outside source this list knows
 * (ChatGPT adds `utm_source=chatgpt.com` to the links it cites, and its apps
 * often send no referrer). The tags this product puts on its own links
 * (`utm_source=create-db-frontend`, `create-db`, `utm_medium=claim_button`)
 * say how the visitor moved inside the product, not where they came from, and
 * are skipped. A claim link of the CLI, the MCP server or the HTTP API
 * (`utm_medium=cli`, `mcp`, `api`) is handled in acq-source.ts.
 *
 * The utm, referrer and click id rules are copies of `EXACT_UTM_SOURCES`,
 * `classifyReferrer` and `CLICK_ID_SOURCES` in prisma/web
 * packages/ui/src/lib/source.ts (also used by the Console), keep them in step.
 * Two deliberate differences: a github.com referrer names nothing here (see
 * classifyReferrer), and a utm_source outside the table names nothing instead
 * of `other`.
 */

/** Outside utm_source values that name a source. Our own tags are not here. */
const UTM_SOURCES: Record<string, AcqSource> = {
  "chatgpt.com": "chatgpt",
  chatgpt: "chatgpt",
  openai: "chatgpt",
  claude: "claude",
  "claude.ai": "claude",
  anthropic: "claude",
  gemini: "gemini",
  grok: "grok",
  gravity: "other_ai",
  google: "google",
  bing: "bing",
  reddit: "social",
  youtube: "social",
  x: "social",
  twitter: "social",
  vercel: "vercel",
};

/** utm_medium values that mark a hop inside the product, not a source. */
const OWN_UTM_MEDIUMS = new Set(["cli", "mcp", "api", "claim_button", "connect_copy"]);

/** The outside source a landing's campaign tags name, if any. */
export function classifyUtm(params: URLSearchParams): AcqSource | undefined {
  const medium = params.get("utm_medium")?.trim().toLowerCase() ?? "";
  if (OWN_UTM_MEDIUMS.has(medium)) return undefined;
  const source = params.get("utm_source")?.trim().toLowerCase() ?? "";
  if (!source) return undefined;
  const exact = lookup(UTM_SOURCES, source);
  if (exact) return exact;
  if (source.includes("perplexity")) return "perplexity";
  if (source.includes("copilot")) return "copilot";
  return undefined;
}

/** Ad click ids that name a source on their own, in priority order. */
const CLICK_ID_SOURCES: ReadonlyArray<readonly [string, AcqSource]> = [
  ["gclid", "google"],
  ["wbraid", "google"],
  ["gbraid", "google"],
  ["oppref", "chatgpt"],
  ["msclkid", "bing"],
];

/** prisma.io and the other domains we own. */
const INTERNAL_DOMAINS = [
  "prisma.io",
  "prisma-data.net",
  "prisma.sh",
  "prismagraphql.com",
  "prisma.build",
];

const EXACT_REFERRER_HOSTS: Record<string, AcqSource> = {
  "chatgpt.com": "chatgpt",
  "chat.openai.com": "chatgpt",
  "claude.ai": "claude",
  "gemini.google.com": "gemini",
  "perplexity.ai": "perplexity",
  "copilot.microsoft.com": "copilot",
  "m365.cloud.microsoft": "copilot",
  "grok.com": "grok",
  "chat.deepseek.com": "other_ai",
  "chat.mistral.ai": "other_ai",
  "you.com": "other_ai",
  "phind.com": "other_ai",
  "duck.ai": "other_ai",
  "l.meta.ai": "other_ai",
  "poe.com": "other_ai",
  "doubao.com": "other_ai",
  "yuanbao.tencent.com": "other_ai",
  "api.trygravity.ai": "other_ai",
  "bing.com": "bing",
  "cn.bing.com": "bing",
  "duckduckgo.com": "other_search",
  "kagi.com": "other_search",
  "t.co": "social",
  "x.com": "social",
};

/** Sites whose subdomains count as the site itself, such as `old.reddit.com`. */
const SITE_DOMAINS: ReadonlyArray<readonly [string, AcqSource]> = [
  ["reddit.com", "social"],
  ["youtube.com", "social"],
  ["naver.com", "other_search"],
];

/** Google search on any country domain: `google.de`, `google.co.uk`, `google.com.br`. */
const GOOGLE_SEARCH_HOST = /^google\.(?:com|cat|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/;
const YANDEX_HOST = /^yandex\.(?:com|[a-z]{2}|com\.[a-z]{2})$/;

/** Mobile apps that send `android-app://<package>/` as the referrer. */
const APP_REFERRERS: Record<string, AcqSource> = {
  "com.openai.chatgpt": "chatgpt",
  "com.anthropic.claude": "claude",
};

/** A table entry, own keys only: `constructor` or `__proto__` name nothing. */
function lookup(
  table: Record<string, AcqSource>,
  key: string
): AcqSource | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function referrerHost(
  referrer: string
): { host: string; app: boolean } | undefined {
  if (!referrer || referrer.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(referrer);
  } catch {
    return undefined;
  }
  if (url.protocol === "android-app:") {
    return { host: url.hostname.toLowerCase(), app: true };
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    return undefined;
  }
  const host = url.hostname
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^www\./, "");
  return host ? { host, app: false } : undefined;
}

/**
 * The source a referrer host names, or `undefined` when it names none: no
 * referrer, an invalid one, one of our own domains, or a sign-in page.
 */
export function classifyReferrer(
  referrer: string | null | undefined
): AcqSource | undefined {
  const parsed = referrerHost(referrer ?? "");
  if (!parsed) return undefined;
  const { host, app } = parsed;
  if (app) return lookup(APP_REFERRERS, host) ?? "other";
  if (INTERNAL_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    return undefined;
  }
  // A sign-in page sent the visitor back, not a link. GitHub sends only its
  // origin to other sites (strict-origin-when-cross-origin), so the return
  // from a GitHub sign-in on the claim flow looks like any github.com link:
  // unlike prisma.io, this site gets those returns, so every github.com
  // referrer names nothing here.
  if (host === "accounts.google.com" || host === "github.com") {
    return undefined;
  }

  const exact = lookup(EXACT_REFERRER_HOSTS, host);
  if (exact) return exact;
  if (host.endsWith(".m365copilotapp.svc.cloud.microsoft")) return "copilot";
  if (GOOGLE_SEARCH_HOST.test(host)) return "google";
  if (YANDEX_HOST.test(host)) return "other_search";
  for (const [domain, source] of SITE_DOMAINS) {
    if (host === domain || host.endsWith(`.${domain}`)) return source;
  }
  // Gmail, Docs, Cloud and every other Google host are not Google search.
  return "other";
}

/** The source an ad click id on the landing URL names, if any. */
export function classifyClickIds(params: URLSearchParams): AcqSource | undefined {
  return CLICK_ID_SOURCES.find(([key]) => params.get(key))?.[1];
}

/**
 * The landing's own touch, in prisma/web's order: campaign tags, then a click
 * id, then the referrer host.
 */
export function landingSource(
  params: URLSearchParams,
  referrer: string | null | undefined
): AcqSource | undefined {
  return classifyUtm(params) ?? classifyClickIds(params) ?? classifyReferrer(referrer);
}
