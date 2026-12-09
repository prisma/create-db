import { AnimatedWordmark } from "@/components/brand/AnimatedWordmark";
import { Bluesky, Github, Linkedin, Mail, XSocial, Youtube } from "@/components/brand/FormaIcons";

// prisma.io's footer (apps/site/src/components/footer.tsx), at the same sizes:
// brand block on the left (logo, email, Google preferred-source link,
// copyright), link columns on the right, and the giant wordmark rising out
// of the page's bottom edge. The links and socials are copied from the
// site's shared footer data (packages/ui/src/data/site-footer.ts); its hrefs
// are root-relative on prisma.io, so here they are made absolute.

const SITE = "https://www.prisma.io";

const COLUMNS = [
  {
    title: "Product",
    items: [
      { label: "Postgres", href: "/postgres" },
      { label: "Compute", href: "/compute" },
      { label: "ORM", href: "/orm" },
      { label: "Stack", href: "/stack" },
      { label: "Pricing", href: "/pricing" },
      { label: "Changelog", href: "/changelog" },
    ],
  },
  {
    title: "Company",
    items: [
      { label: "About", href: "/company" },
      { label: "Careers", href: "/company/careers" },
      { label: "Blog", href: "/blog" },
      { label: "Customers", href: "/customers" },
      { label: "Programs", href: "/programs" },
    ],
  },
  {
    title: "Resources",
    items: [
      { label: "Docs", href: "/docs" },
      { label: "Postgres guides", href: "/postgres/guides" },
      { label: "Compute guides", href: "/compute/guides" },
      { label: "Apps", href: "/apps" },
      { label: "Compare", href: "/compare" },
      { label: "Extensions", href: "/extensions" },
      { label: "Data Guide", href: "https://www.prisma.io/dataguide" },
      { label: "Support", href: "/support" },
      { label: "Community", href: "/community" },
    ],
  },
  {
    title: "Legal & Trust",
    items: [
      { label: "All Legal Documents", href: "/legal" },
      { label: "DPA", href: "/legal/dpa" },
      { label: "Security & Compliance", href: "/legal/security-and-compliance" },
      { label: "SLA", href: "/legal/sla" },
      { label: "Status", href: "https://www.prisma-status.com" },
      { label: "Terms of Service", href: "/legal/terms" },
      { label: "Trust Center", href: "https://trust.prisma.io/" },
    ],
  },
] as const;

const SOCIALS = [
  { label: "Twitter", href: "https://twitter.com/prisma", Icon: XSocial },
  { label: "LinkedIn", href: "https://linkedin.com/company/prisma-io", Icon: Linkedin },
  { label: "GitHub", href: "https://github.com/prisma", Icon: Github },
  { label: "YouTube", href: "https://www.youtube.com/prismadata", Icon: Youtube },
  { label: "Bluesky", href: "https://bsky.app/profile/prisma.io", Icon: Bluesky },
] as const;

const absolute = (href: string) => (href.startsWith("/") ? `${SITE}${href}` : href);

const contactLinkClass =
  "inline-flex items-center gap-2.5 text-sm leading-5 text-muted-foreground transition-colors hover:text-foreground";

const columnLinkClass =
  "block text-sm leading-5 text-muted-foreground transition-colors hover:text-foreground";

// The site's Google "Preferred Sources" G, drawn in currentColor
// (packages/ui/src/components/google-preferred-source.tsx, monochrome).
const GoogleG = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" className="size-4 shrink-0">
    <path
      fill="currentColor"
      d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47a5.53 5.53 0 0 1-2.4 3.63v3h3.87c2.26-2.09 3.55-5.17 3.55-8.87Z"
    />
    <path
      fill="currentColor"
      d="M12 24c3.24 0 5.95-1.08 7.94-2.91l-3.87-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09A12 12 0 0 0 12 24Z"
    />
    <path
      fill="currentColor"
      d="M5.27 14.29A7.2 7.2 0 0 1 4.89 12c0-.8.14-1.57.38-2.29V6.62H1.29A12 12 0 0 0 0 12c0 1.94.46 3.77 1.29 5.38l3.98-3.09Z"
    />
    <path
      fill="currentColor"
      d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.62l3.98 3.09C6.22 6.86 8.87 4.75 12 4.75Z"
    />
  </svg>
);

export function Footer() {
  return (
    // mt-auto pins the footer to the bottom on short pages. The top padding
    // is double the site's, since the panel above has no bottom padding.
    <footer className="mt-auto w-full overflow-hidden bg-white pt-24 sm:pt-32">
      <div className="mx-auto max-w-[96rem] px-6 sm:px-10">
        <div className="grid items-start gap-12 lg:grid-cols-[1.1fr_2.4fr] lg:gap-20">
          <div className="flex max-w-xs flex-col items-start">
            <a href={SITE} target="_blank" rel="noopener noreferrer" className="self-start">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/logo/full-color.svg" alt="Prisma" className="h-7 w-auto" />
            </a>
            <div className="mt-3 flex flex-col items-start gap-3">
              <a href="mailto:hello@prisma.io" className={contactLinkClass}>
                <Mail className="size-4 shrink-0" aria-hidden />
                hello@prisma.io
              </a>
              <a
                href="https://www.google.com/preferences/source?q=prisma.io"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Make us preferred on Google (opens Google search preferences)"
                className={contactLinkClass}
              >
                <GoogleG />
                <span>Make us preferred on Google</span>
              </a>
            </div>
            <p className="mt-3 text-sm leading-5 text-muted-foreground">
              &copy; {new Date().getFullYear()} Prisma Data, Inc. All rights reserved.
            </p>
          </div>

          <div className="grid grid-cols-2 items-start gap-x-8 gap-y-8 sm:grid-cols-4 xl:grid-cols-5">
            {COLUMNS.map(({ title, items }) => (
              <div key={title}>
                <h3 className="mb-3 text-sm font-semibold leading-5 text-foreground">{title}</h3>
                <ul className="space-y-3 text-sm leading-5">
                  {items.map((item) => (
                    <li key={item.href}>
                      <a
                        href={absolute(item.href)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={columnLinkClass}
                      >
                        {item.label}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ))}

            <div>
              <h3 className="mb-3 text-sm font-semibold leading-5 text-foreground">Social Media</h3>
              <ul className="space-y-3 text-sm leading-5">
                {SOCIALS.map(({ label, href, Icon }) => (
                  <li key={label}>
                    <a
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-2.5 text-sm leading-5 text-muted-foreground transition-colors hover:text-foreground"
                    >
                      <Icon className="size-4" aria-hidden />
                      {label}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>

        {/* The giant wordmark, kept inside the content width: the letters
            span it and the rays bleed off past the right. */}
        <div className="pointer-events-none relative mt-12 pb-6">
          <div className="w-[116.1%]">
            <AnimatedWordmark />
          </div>
        </div>
      </div>
    </footer>
  );
}
