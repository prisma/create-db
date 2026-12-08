import { ArrowRight } from "lucide-react";
import { HomeHero } from "@/components/HomeHero";
import { ClientRedirect } from "../components/ClientRedirect";

const Code = ({ children }: { children: React.ReactNode }) => (
  <code className="font-mono text-[0.9em] font-semibold text-ink">{children}</code>
);

// Everything is said once on the page. The hero covers: free, instant, no
// account, card or config, browser or terminal (its two buttons), a standard
// connection string, and 72 hours unless claimed. These steps carry only what
// it doesn't.
const STEPS = [
  {
    title: "Create it anywhere",
    description: (
      <>
        Run <Code>npx create-db</Code> from a script, a CI pipeline or an AI agent, and pick a
        region with <Code>--region</Code>. In the browser, it&apos;s one click.
      </>
    ),
    link: { label: "Create a database", href: "/web/connect", external: false },
  },
  {
    title: "Build with it",
    description:
      "Design tables in the schema editor and browse your data in Prisma Studio, both in the browser. Or connect any Postgres client or ORM.",
    link: {
      label: "Read the Prisma Postgres docs",
      href: "https://www.prisma.io/docs/postgres",
      external: true,
    },
  },
  {
    title: "Keep it",
    description:
      "Claiming moves the database into your Prisma account, data included. From then on it works like any other Prisma Postgres database.",
    link: {
      label: "Create a Prisma account",
      href: "https://console.prisma.io/sign-up?utm_campaign=create_db&utm_source=create_db_web",
      external: true,
    },
  },
];

interface PageProps {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}

export default async function HomePage({ searchParams }: PageProps) {
  const resolvedSearchParams = await searchParams;
  return (
    <div className="w-full">
      <ClientRedirect searchParams={resolvedSearchParams} />

      <HomeHero />

      {/* The prisma.io /affiliates steps: an open sequence, not cards, each
          step hanging from a neutral hairline. */}
      <section aria-labelledby="how-it-works" className="px-4 pt-20 sm:px-8 sm:pt-24">
        <div className="mx-auto max-w-site">
          <h2 id="how-it-works" className="sr-only">
            How it works
          </h2>
          <ol className="grid gap-x-12 gap-y-12 lg:grid-cols-3">
            {STEPS.map((step, i) => (
              <li key={step.title} className="flex flex-col border-t border-black/[0.08] pt-7">
                <h3 className="flex items-baseline gap-3 text-[clamp(1.25rem,1.6vw,1.5rem)] leading-[1.2]">
                  {/* the visible number is decoration; screen readers get
                      "Step 1: Create it anywhere" */}
                  <span aria-hidden className="tabular-nums text-muted-foreground">
                    {i + 1}
                  </span>
                  <span className="sr-only">Step {i + 1}: </span>
                  {step.title}
                </h3>
                <p className="mt-3 max-w-[44ch] text-pretty text-base leading-relaxed text-muted-foreground">
                  {step.description}
                </p>
                <a
                  href={step.link.href}
                  {...(step.link.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                  className="group mt-auto flex w-fit items-center gap-1.5 pt-6 text-sm font-semibold text-foreground transition-colors hover:text-prism-cyan-700"
                >
                  {step.link.label}
                  <ArrowRight
                    className="size-4 transition-transform duration-300 group-hover:translate-x-1 motion-reduce:transition-none"
                    aria-hidden
                  />
                </a>
              </li>
            ))}
          </ol>
        </div>
      </section>
    </div>
  );
}
