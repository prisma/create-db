import { ArrowRight } from "lucide-react";
import { SolidButton } from "@/components/brand/SolidButton";
import { PrismRay, Texture } from "@/components/brand/Brand";
import { GlassPrismSpin } from "@/components/brand/GlassPrismSpin";
import { CodeSnippet } from "@/components/CodeSnippet";

// The claim window, the one deadline on the page: ink, semibold, and a thin
// brand-yellow underline (yellow is the brand's attention colour).
const Window = () => (
  <strong className="font-semibold text-ink underline decoration-prism-yellow-300 decoration-2 underline-offset-4">
    72 hours
  </strong>
);

const Code = ({ children }: { children: React.ReactNode }) => (
  <code className="whitespace-nowrap font-mono text-[0.9em] font-semibold text-ink">
    {children}
  </code>
);

// Everything is said once on the page. The hero covers: free, instant, no
// account, card or config, browser or terminal (its two controls), and that
// the database is temporary and can be claimed. The steps carry the rest,
// including the 72-hour deletion in "Keep it". Step 1 links the create-db
// docs (flags, regions, --ttl, --json) and names the CLI's one requirement
// (Node.js 20.12+, per the create-db docs) instead of repeating the button.
const STEPS: {
  title: string;
  description: React.ReactNode;
  /** One short line, shown instead of the description below lg. */
  short: React.ReactNode;
  link?: { label: string; href: string };
}[] = [
  {
    title: "Create it anywhere",
    description: (
      <>
        Run <Code>npx create-db</Code> from a script, a CI pipeline or an AI agent, and pick a
        region with <Code>--region</Code>. Needs Node.js 20.12 or newer.
      </>
    ),
    short: "From a script, CI or an AI agent, in any region.",
    link: {
      label: "Read the create-db docs",
      href: "https://www.prisma.io/docs/postgres/npx-create-db",
    },
  },
  {
    title: "Build with it",
    description:
      "Design tables in the schema editor and browse your data in Prisma Studio, both in the browser. Or connect any Postgres client or ORM.",
    short: "Design tables and browse data in the browser.",
    link: { label: "Read the Prisma Postgres docs", href: "https://www.prisma.io/docs/postgres" },
  },
  {
    title: "Keep it",
    description: (
      <>
        Unclaimed databases are deleted after <Window />, data included. Claim it to keep it on the{" "}
        <a
          href="https://www.prisma.io/postgres/free-postgresql-hosting?utm_campaign=create_db&utm_source=create_db_web"
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-ink underline decoration-black/25 underline-offset-4 transition-colors hover:decoration-ink"
        >
          Free plan
        </a>
        : 2 GB and 200,000 operations a month, no card.
      </>
    ),
    short: (
      <>
        Deleted after <Window /> unless you claim it.
      </>
    ),
    link: {
      label: "Create a Prisma account",
      href: "https://console.prisma.io/sign-up?utm_campaign=create_db&utm_source=create_db_web",
    },
  },
];

// The home hero, laid out the way railway.com lays out its own: one centred
// column (headline, one-line subheadline, the two controls side by side),
// and the steps as the panel's base, a full-bleed strip of three cells split
// by hairlines like Railway's logo grid. The ray and the glass database sit
// in the background on the right. The prisma.io header sits over the top of
// the panel (see Navbar).
//
// The panel is at least one screen tall at every size and the lead centres
// in the space above the strip, so everything sits above the fold. Below lg
// the steps stack as compact rows (title and one short line) so all three
// show without swiping. On a screen too short for that, the panel grows
// rather than clipping.
export function HomeHero() {
  return (
    <section className="w-full px-3 pt-3 sm:px-4 sm:pt-4">
      <div className="relative mx-auto flex max-w-[96rem] flex-col overflow-hidden rounded-[1.5rem] border border-black/[0.06] bg-white min-h-[calc(100svh-1.5rem)] sm:min-h-[calc(100svh-2rem)]">
        {/* Spectral bottom: wash and beam fan dispersing to white above
            (same values as the site's hero). */}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[30rem] overflow-hidden"
        >
          <div
            className="absolute -bottom-1/3 left-1/2 h-[120%] w-[160%] -translate-x-1/2"
            style={{
              background: [
                "radial-gradient(52% 40% at 30% 100%, color-mix(in srgb, var(--color-prism-cyan-400) 34%, transparent), transparent 68%)",
                "radial-gradient(44% 36% at 52% 100%, color-mix(in srgb, var(--color-prism-yellow-300) 26%, transparent), transparent 66%)",
                "radial-gradient(42% 30% at 74% 100%, color-mix(in srgb, var(--color-prism-red-400) 28%, transparent), transparent 68%)",
              ].join(","),
            }}
          />
          <div className="absolute bottom-[-24rem] left-[10%] h-[60rem] w-36 origin-bottom rotate-[-28deg] bg-prism-cyan-300/50 blur-[64px]" />
          <div className="absolute bottom-[-26rem] left-1/2 h-[62rem] w-44 origin-bottom -translate-x-1/2 rotate-[5deg] bg-prism-yellow-200/60 blur-[72px]" />
          <div className="absolute bottom-[-28rem] right-[8%] h-[60rem] w-36 origin-bottom rotate-[28deg] bg-prism-red-300/50 blur-[64px]" />
          <div className="absolute inset-x-0 top-0 h-64 bg-gradient-to-t from-transparent via-white/60 to-white" />
        </div>

        {/* Background: the ray and the glass database it passes through,
            on the empty right side beside the centred copy (as /affiliates
            places them). xl up only: narrower screens have no free side. */}
        <div aria-hidden className="pointer-events-none absolute inset-0 max-xl:hidden">
          <PrismRay
            className="left-[calc(50%+31rem)] top-[42%] h-20 w-[56rem] -translate-x-1/2 -translate-y-1/2"
            angle={-50}
            intensity="hero"
          />
          <GlassPrismSpin
            shape="database"
            className="left-[calc(50%+31rem)] top-[42%] w-[22rem] -translate-x-1/2 -translate-y-1/2"
          />
        </div>

        <Texture opacity={0.06} />

        {/* The lead: one centred column. Top padding clears the header laid
            over the panel. */}
        <div className="relative flex flex-1 flex-col items-center justify-center px-4 pb-8 pt-24 text-center sm:px-8 sm:pb-12 sm:pt-28 lg:pb-16 lg:pt-32">
          <h1 className="max-w-[18ch] text-balance text-[clamp(2.25rem,4vw,3.5rem)] leading-[1.05]">
            Get a free, instant Prisma Postgres database
          </h1>
          <p className="mt-4 max-w-[52ch] text-balance text-base leading-relaxed text-muted-foreground sm:mt-5 sm:text-lg">
            No account, card or config needed. You get a temporary Postgres database you can claim
            to keep.
          </p>
          <div className="mt-6 flex w-full flex-wrap items-center justify-center gap-2.5 sm:mt-8 sm:w-auto sm:gap-3">
            <SolidButton href="/web/connect" className="max-sm:w-full">
              Create a database
            </SolidButton>
            <CodeSnippet />
          </div>
        </div>

        {/* The base: the steps as one strip of hairline-divided cells. */}
        <section aria-labelledby="how-it-works" className="relative border-t border-black/[0.06]">
          <h2 id="how-it-works" className="sr-only">
            How it works
          </h2>
          {/* Below lg the cells stack as compact rows; lg up they sit side
              by side with the full description. */}
          <ol className="divide-y divide-black/[0.06] bg-white/70 lg:grid lg:grid-cols-3 lg:divide-x lg:divide-y-0">
            {STEPS.map((step, i) => (
              <li
                key={step.title}
                className="flex flex-col px-5 py-3.5 sm:px-8 sm:py-4 lg:py-10 xl:px-10"
              >
                <h3 className="flex items-baseline gap-3 text-base leading-[1.2] lg:text-[clamp(1.125rem,1.4vw,1.375rem)]">
                  {/* the visible number is decoration; screen readers get
                      "Step 1: Create it anywhere" */}
                  <span aria-hidden className="tabular-nums text-muted-foreground">
                    {i + 1}
                  </span>
                  <span className="sr-only">Step {i + 1}: </span>
                  {step.title}
                </h3>
                <p className="mt-3 hidden max-w-[48ch] text-pretty text-[0.9375rem] leading-relaxed text-muted-foreground lg:block">
                  {step.description}
                </p>
                <p className="mt-1 text-sm leading-snug text-muted-foreground lg:hidden">
                  {step.short}
                </p>
                {step.link ? (
                  <a
                    href={step.link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group mt-auto flex w-fit items-center gap-1.5 pt-1.5 text-sm font-semibold text-foreground lg:pt-5"
                  >
                    {step.link.label}
                    <ArrowRight
                      className="size-4 transition-transform duration-300 group-hover:translate-x-1 motion-reduce:transition-none"
                      aria-hidden
                    />
                  </a>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
      </div>
    </section>
  );
}
