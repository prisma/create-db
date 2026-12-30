/**
 * The page behind the button in the email "Keep this database?", as plain HTML
 * from the server. It is not a React page on purpose: only the person may press
 * its buttons, so it runs no script at all. Its Content-Security-Policy allows
 * none, and no other site can frame it.
 */

/** What the create-db worker says about a link; see `KeepState` in its `src/keep/contract.ts`. */
export type KeepState =
  | "kept"
  | "declined"
  | "ended"
  | "link_not_valid"
  | "account_unavailable"
  | "workspace_limit"
  | "try_again"
  | "closed";

type OpenLink = {
  state: "open";
  agent: string;
  /** The address with most of it hidden. */
  emailHint: string;
  databaseCreatedAt: string;
  deletionDate: string;
};

export type KeepView = { state: KeepState } | OpenLink;

/** What became of a click, when reading the link again can't tell it. */
const NOTICES = [
  "try_again",
  "workspace_limit",
  "account_unavailable",
  "closed",
  "ended",
  // Only after "This wasn't me".
  "decline_again",
  "already_kept",
] as const;

export type Notice = (typeof NOTICES)[number];

export function parseNotice(value: unknown): Notice | undefined {
  return NOTICES.find((notice) => notice === value);
}

const AGENT_NAMES = new Map([
  ["codex", "Codex"],
  ["claude", "Claude"],
  ["antigravity", "Antigravity"],
  ["zed", "Zed"],
  ["t3code", "T3 Code"],
  ["opencode", "OpenCode"],
  ["cursor", "Cursor"],
  ["gemini", "Gemini"],
  ["windsurf", "Windsurf"],
  ["githubcopilot", "GitHub Copilot"],
  ["openai", "ChatGPT"],
]);

const SUPPORT = '<a href="mailto:support@prisma.io">support@prisma.io</a>';
const ACCOUNT_UNAVAILABLE = `We can't use this email address for an account. Please write to ${SUPPORT}.`;
const WORKSPACE_LIMIT =
  "You can keep up to 5 databases in 24 hours this way. Nothing is lost. Press the button again tomorrow.";
const DECLINE_AGAIN = `That didn't work yet. Wait a minute, then press "This wasn't me" again.`;
const ALREADY_KEPT = `You already said yes to this. Wasn't that you? Write to ${SUPPORT}.`;
const DECLINE_FORM = `<form method="post">
<button name="action" value="decline">This wasn't me</button>
</form>`;

type Page = {
  title: string;
  /** HTML, like the notices. */
  body: string;
  /** What can stand above the page after a click. */
  notices?: Partial<Record<Notice, string>>;
  status?: number;
};

const PAGES: Record<KeepState, Page> = {
  kept: {
    title: "It's yours",
    notices: { already_kept: ALREADY_KEPT },
    body: `<p>The database is in your Prisma account and no longer has a deletion date.</p>
<p>Sign in with the address that got our email. With GitHub, it must be your main address there. No password yet? Choose "Forgot password".</p>
<p>We've sent you one more email, with a link to the database.</p>
<a class="button" href="https://console.prisma.io/">Open Prisma Console</a>`,
  },
  declined: {
    title: "Thanks, we've stopped it",
    body: `<p>We removed your address from this request, and we won't email you about this for 12 months. To remember that, we keep a scrambled copy of the address.</p>
<p>If nobody keeps the database, we delete it.</p>
<p>Pressed it by mistake? Write to ${SUPPORT}.</p>`,
  },
  ended: {
    title: "This link doesn't work any more",
    notices: { decline_again: DECLINE_AGAIN },
    body: `<p>The database was deleted, it's already in an account, or a newer email from us has replaced this one.</p>
<p>If you asked for this, look for our newest email, or ask your coding agent to send one.</p>
<p>If you didn't, tell us:</p>
${DECLINE_FORM}`,
  },
  link_not_valid: {
    status: 404,
    title: "This link doesn't work any more",
    body: "<p>If you asked for this, look for a newer email from us, or ask your coding agent to send one. If you didn't, you don't need to do anything.</p>",
  },
  try_again: {
    status: 503,
    title: "Please try again in a minute",
    body: "<p>We couldn't load this page. Nothing is lost.</p>",
  },
  closed: {
    status: 503,
    title: "This is paused at the moment",
    body: "<p>Nothing is lost. Please open the link in our email again in a few days.</p>",
  },
  account_unavailable: {
    title: "We can't use this address",
    body: `<p>${ACCOUNT_UNAVAILABLE}</p>`,
  },
  workspace_limit: {
    title: "Please try again tomorrow",
    body: `<p>${WORKSPACE_LIMIT}</p>`,
  },
};

/** A "This wasn't me" that removed the address, but not the longer deletion time. */
const HALF_DECLINED: Page = {
  title: "Please try again in a minute",
  body: `<p>We removed your address from this request, but we couldn't finish yet. Please press the button once more.</p>
${DECLINE_FORM}`,
};

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** `29 December 2026`, in UTC. */
function formatDay(date: string): string {
  const day = new Date(date).toLocaleDateString("en-GB", {
    dateStyle: "long",
    timeZone: "UTC",
  });
  return escapeHtml(day);
}

function openPage(link: OpenLink): Page {
  const deletionDay = formatDay(link.deletionDate);
  return {
    title: "Keep this database?",
    notices: {
      try_again:
        "That didn't work yet. Nothing is lost. Wait a minute, then press the button again.",
      workspace_limit: WORKSPACE_LIMIT,
      account_unavailable: ACCOUNT_UNAVAILABLE,
      closed: `We've paused this. Your database stays until ${deletionDay}. Please press the button again in a few days.`,
      decline_again: DECLINE_AGAIN,
      already_kept: ALREADY_KEPT,
    },
    body: `<p>${AGENT_NAMES.get(link.agent) ?? "A coding agent"} asked us to keep a Prisma Postgres database from ${formatDay(link.databaseCreatedAt)} for ${escapeHtml(link.emailHint)}.</p>
<p>If you keep it, it moves to your Prisma account. If you don't have one, we create it for free, no card needed. By pressing "Keep it", you agree to our <a href="https://www.pris.ly/terms" target="_blank" rel="noopener noreferrer">Terms of Service</a> and <a href="https://www.pris.ly/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</p>
<p><strong>Only keep it if you asked for this.</strong> Whoever made the database can still open it until you replace its connection string.</p>
<p>If you do nothing, we delete it on ${deletionDay}.</p>
<form method="post">
<button name="action" value="keep" class="primary">Keep it</button>
<button name="action" value="decline">This wasn't me</button>
</form>`,
  };
}

// The app's brand tokens; see app/globals.css.
const STYLE = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:#f4f5f7;color:#3a3b3c;font:400 16px/1.6 Inter,system-ui,sans-serif}
main{width:100%;max-width:36rem;padding:40px;background:#fff;border:1px solid #e5e5e5;border-radius:24px}
h1{margin:0;color:#151515;font:500 2rem/1.1 Sora,Inter,system-ui,sans-serif;text-wrap:balance}
p{margin:16px 0 0;overflow-wrap:anywhere;text-wrap:pretty}
a,strong{color:#151515}
.brand{margin:0 0 24px;font-weight:600;color:#646567}
.notice{margin:0 0 24px;padding:12px 16px;border-radius:12px;background:#fff7e0;color:#7a4200}
form{display:flex;flex-wrap:wrap;gap:12px;margin:32px 0 0}
button,.button{padding:12px 24px;border:1px solid #151515;border-radius:9999px;background:#fff;color:#151515;font:inherit;font-weight:600;text-align:center;text-decoration:none;cursor:pointer}
.primary,.button{background:#151515;color:#f9faf5}
.button{display:inline-block;margin-top:32px}
button:focus-visible,a:focus-visible{outline:2px solid #151515;outline-offset:3px}
@media (max-width:480px){main{padding:24px}button,.button{width:100%}}
`;

function pageHeaders(nonce: string): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": [
      "default-src 'none'",
      `style-src 'nonce-${nonce}'`,
      "form-action 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "Cross-Origin-Opener-Policy": "same-origin",
    // Other sites learn where a visitor came from, but never the link itself.
    // `no-referrer` would send the form with `Origin: null`; see `isSameOrigin`.
    "Referrer-Policy": "strict-origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex",
  };
}

function render(
  { title, body, notices, status = 200 }: Page,
  notice?: Notice
): Response {
  const noticeText = notice && notices?.[notice];
  const nonce = crypto.randomUUID();
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Prisma Postgres</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
<p class="brand">Prisma Postgres</p>
${noticeText ? `<p class="notice" role="status">${noticeText}</p>\n` : ""}<h1>${title}</h1>
${body}
</main>
</body>
</html>`;
  return new Response(html, { status, headers: pageHeaders(nonce) });
}

/** The page of a link. A state this worker doesn't know yet reads like `try_again`. */
export function renderKeepPage(view: KeepView, notice?: Notice): Response {
  if (view.state === "open") {
    return render(notice === "ended" ? PAGES.ended : openPage(view), notice);
  }
  if (view.state === "declined" && notice === "decline_again") {
    return render(HALF_DECLINED);
  }
  return render(PAGES[view.state] ?? PAGES.try_again, notice);
}

/** For a caller with too many calls (429), or when nobody can count them (503). */
export function renderRefusal(status: 429 | 503): Response {
  const response = render({ ...PAGES.try_again, status });
  if (status === 429) response.headers.set("Retry-After", "60");
  return response;
}

/** The answer to `HEAD`: the page's headers alone. */
export function renderHead(): Response {
  return new Response(null, { headers: pageHeaders(crypto.randomUUID()) });
}
