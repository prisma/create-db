/** A fixed list of client families. First match wins, so a token that appears
 * inside another client's User-Agent comes first: Claude Code sends
 * "Claude-User (claude-code/...)", and most bots also say "Mozilla/5.0". */
const FAMILIES = [
  // Our own checks of these URLs, so they can be left out of counts.
  ["check", /create-db-check/i],
  ["claude-code", /claude-code/i],
  ["gptbot", /gptbot/i],
  ["oai-searchbot", /oai-searchbot/i],
  ["chatgpt-user", /chatgpt-user/i],
  ["claudebot", /claudebot/i],
  ["claude-searchbot", /claude-searchbot/i],
  ["claude-user", /claude-user/i],
  ["perplexitybot", /perplexitybot/i],
  ["perplexity-user", /perplexity-user/i],
  ["googlebot", /googlebot/i],
  ["google-other", /googleother|google-cloudvertexbot|google-inspectiontool/i],
  ["bingbot", /bingbot/i],
  ["meta", /meta-external|meta-webindexer|facebookexternalhit|facebookbot/i],
  ["applebot", /applebot/i],
  ["amazonbot", /amazonbot/i],
  ["bytespider", /bytespider/i],
  ["ccbot", /ccbot/i],
  ["duckduckbot", /duckduckbot|duckassistbot/i],
  ["mistralai-user", /mistralai-user/i],
  ["curl", /^curl\//i],
  ["wget", /^wget\//i],
  ["python", /python|aiohttp|httpx/i],
  ["node", /^node\b|undici|axios|node-fetch|^got\b|^bun\/|^deno\//i],
  ["go", /go-http-client/i],
  ["other-bot", /bot\b|crawler|spider|scraper/i],
  ["browser", /^mozilla\//i],
] as const;

export type ClientFamily = (typeof FAMILIES)[number][0] | "none" | "other";

/** Reduce a User-Agent to one name from the list above. The return value is
 * always one of those names, never a part of the header. */
export function clientFamily(
  userAgent: string | null | undefined
): ClientFamily {
  // A header is a string or missing. Anything else is a caller's mistake and
  // gets the same answer as no header, so this can't throw.
  if (typeof userAgent !== "string") return "none";
  const value = userAgent.trim().slice(0, 512);
  if (!value) return "none";
  return FAMILIES.find(([, pattern]) => pattern.test(value))?.[0] ?? "other";
}
