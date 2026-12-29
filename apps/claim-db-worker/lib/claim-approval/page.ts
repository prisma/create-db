/**
 * The approval page, as plain HTML from the server. It is not a React page on
 * purpose: only the person may press its buttons, so it runs no script at all.
 * Its Content-Security-Policy allows none, and no other site can frame it.
 */

const NOTICES = {
  "sign-in-again": "This sign-in didn't start in this browser, or it took too long. Sign in once more to go on.",
  "sign-in-failed": "The sign-in didn't work. Please try again.",
  "account-unreadable": "We couldn't read your account and workspace. Please sign in again.",
  "account-changed": "You signed in with another account or workspace in the meantime. Check the details below and decide again.",
  "try-again": "We couldn't reach Prisma Postgres. Please try again.",
  "transfer-failed":
    "The database couldn't be moved to this workspace. Try again, or choose another workspace.",
  busy: "Your database is being saved. Reload this page in a few seconds.",
} as const;

export type Notice = keyof typeof NOTICES;

export function parseNotice(value: unknown): Notice | undefined {
  return typeof value === "string" && Object.hasOwn(NOTICES, value)
    ? (value as Notice)
    : undefined;
}

export type Fact = { label: string; value: string };
export type Action = {
  action: "sign-in" | "keep" | "cancel";
  label: string;
  primary?: boolean;
};

export type ApprovalPage = {
  title: string;
  text: string;
  notice?: Notice;
  facts?: Fact[];
  actions?: Action[];
  /** Goes back with the form, to tell which account the page showed. */
  confirmation?: string;
  link?: { href: string; label: string };
  status?: number;
  /** `Set-Cookie` headers. */
  cookies?: string[];
};

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// The app's brand tokens; see app/globals.css.
const STYLE = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:#f4f5f7;color:#3a3b3c;font:400 16px/1.6 Inter,system-ui,sans-serif}
main{width:100%;max-width:36rem;padding:40px;background:#fff;border:1px solid #e5e5e5;border-radius:24px}
h1{margin:0;color:#151515;font:500 2rem/1.1 Sora,Inter,system-ui,sans-serif;text-wrap:balance}
p{margin:16px 0 0;text-wrap:pretty}
.brand{margin:0 0 24px;font-weight:600;color:#646567}
.notice{padding:12px 16px;border-radius:12px;background:#fff7e0;color:#7a4200}
dl{margin:24px 0 0;border-top:1px solid #e5e5e5}
dl div{display:flex;flex-wrap:wrap;justify-content:space-between;gap:0 16px;padding:12px 0;border-bottom:1px solid #e5e5e5}
dt{color:#646567}
dd{margin:0;color:#151515;font-weight:600;overflow-wrap:anywhere}
form{display:flex;flex-wrap:wrap;gap:12px;margin:32px 0 0}
button,a.button{padding:12px 24px;border:1px solid #151515;border-radius:9999px;background:#fff;color:#151515;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
button.primary,a.button{background:#151515;color:#f9faf5}
a.button{display:inline-block;margin-top:32px}
button:focus-visible,a:focus-visible{outline:2px solid #151515;outline-offset:3px}
@media (max-width:480px){main{padding:24px}button{width:100%}}
`;

export function renderApprovalPage(page: ApprovalPage): Response {
  const nonce = crypto.randomUUID();
  const facts = page.facts?.length
    ? `<dl>${page.facts
        .map(
          ({ label, value }) =>
            `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`
        )
        .join("")}</dl>`
    : "";
  const actions = page.actions?.length
    ? `<form method="post">${
        page.confirmation
          ? `<input type="hidden" name="confirmation" value="${escapeHtml(page.confirmation)}">`
          : ""
      }${page.actions
        .map(
          ({ action, label, primary }) =>
            `<button name="action" value="${action}"${primary ? ' class="primary"' : ""}>${escapeHtml(label)}</button>`
        )
        .join("")}</form>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(page.title)} | Prisma Postgres</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
<p class="brand">Prisma Postgres</p>
<h1>${escapeHtml(page.title)}</h1>
${page.notice ? `<p class="notice" role="status">${escapeHtml(NOTICES[page.notice])}</p>` : ""}
<p>${escapeHtml(page.text)}</p>
${facts}
${actions}
${page.link ? `<a class="button" href="${escapeHtml(page.link.href)}">${escapeHtml(page.link.label)}</a>` : ""}
</main>
</body>
</html>`;

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": [
      "default-src 'none'",
      `style-src 'nonce-${nonce}'`,
      // The sign-in button answers with a redirect, which this has to allow.
      "form-action 'self' https://auth.prisma.io",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "Cross-Origin-Opener-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    // `no-referrer` would send the form with `Origin: null`; see `isSameOrigin`.
    "Referrer-Policy": "same-origin",
  });
  for (const cookie of page.cookies ?? []) headers.append("Set-Cookie", cookie);
  return new Response(html, { status: page.status ?? 200, headers });
}
