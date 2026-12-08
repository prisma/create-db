import { ArrowRight, Check } from "lucide-react";
import { PrismButton } from "@/components/brand/PrismButton";
import { PrismRay, Texture } from "@/components/brand/Brand";
import { GlassPrismSpin } from "@/components/brand/GlassPrismSpin";
import { CodeSnippet } from "@/components/CodeSnippet";

// Spectral bloom behind the glass prism (as on the prisma.io homepage).
const PRISM_SPECTRUM =
  "conic-gradient(var(--color-prism-yellow-300), var(--color-prism-red-500) 32%, var(--color-prism-cyan-400) 64%, var(--color-prism-yellow-300))";

const CHECKS = [
  { label: "Ready in seconds, with no account or card", color: "text-prism-cyan-500" },
  { label: "A standard Postgres connection string", color: "text-prism-yellow-400" },
  { label: "Claim it within 72 hours to keep it for free", color: "text-prism-red-500" },
];

// The prisma.io copy-only product hero (ProductHero with hideVisual and
// fullHeight, as on /affiliates): a full-height wrapped panel with the copy
// on the left, and the ray and turning glass prism crossing the empty right
// side. The home navbar sits over the top of this panel (see Navbar).
export function HomeHero() {
  return (
    <section className="w-full px-3 pt-3 sm:px-4 sm:pt-4">
      <div className="relative mx-auto flex min-h-[min(calc(100svh-1.5rem),56rem)] max-w-[96rem] flex-col justify-center overflow-hidden rounded-[1.5rem] border border-black/[0.06] bg-white sm:min-h-[min(calc(100svh-2rem),56rem)]">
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

        {/* The ray and the glass database it passes through, in the space a demo
            would take: centred between the copy's measure (~32.5rem) and the
            column's right edge, level with the copy block. lg up for the ray,
            xl up for the prism, so neither crowds the copy. */}
        <div aria-hidden className="pointer-events-none absolute inset-0 px-8 max-lg:hidden">
          <div className="relative mx-auto h-full max-w-site [--px:calc((100%_+_32.5rem)/2)] [--py:calc(50%_+_2rem)]">
            <PrismRay
              className="left-[var(--px)] top-[var(--py)] h-24 w-[64rem] -translate-x-1/2 -translate-y-1/2"
              angle={-50}
              intensity="hero"
            />
            <div
              className="absolute left-[var(--px)] top-[var(--py)] aspect-[4/3] w-[clamp(30rem,46vw,42rem)] -translate-x-1/2 -translate-y-1/2 rounded-full opacity-60 blur-[72px] max-xl:hidden"
              style={{ backgroundImage: PRISM_SPECTRUM }}
            />
            <GlassPrismSpin
              shape="database"
              className="left-[var(--px)] top-[var(--py)] w-[clamp(26rem,40vw,36rem)] -translate-x-1/2 -translate-y-1/2 max-xl:hidden"
            />
          </div>
        </div>

        <Texture opacity={0.06} />

        <div className="relative px-4 sm:px-8">
          {/* top padding clears the navbar laid over the panel */}
          <div className="mx-auto max-w-site pb-12 pt-28 md:pb-16 md:pt-32">
            <div className="flex max-w-[36rem] flex-col items-start">
              <h1 className="text-balance text-[clamp(2.5rem,4vw,3.5rem)] leading-[1.06]">
                Get a free, instant Prisma Postgres database
              </h1>
              <p className="mt-6 max-w-[46ch] text-pretty text-lg leading-relaxed text-muted-foreground">
                No account or config needed. Create one in the browser or from your terminal, build
                with it right away, and claim it when you want to keep it.
              </p>
              <div className="mt-8 flex w-full flex-wrap items-center gap-4">
                <PrismButton href="/web/connect" size="lg" className="max-sm:w-full">
                  Create a database
                  <ArrowRight className="size-5" aria-hidden />
                </PrismButton>
                <CodeSnippet />
              </div>
              <ul className="mt-8 flex w-full flex-col gap-2.5 border-t border-black/[0.07] pt-7">
                {CHECKS.map(({ label, color }) => (
                  <li
                    key={label}
                    className="flex items-start gap-2 text-[0.9375rem] font-semibold text-foreground"
                  >
                    <Check
                      className={`mt-0.5 size-4 shrink-0 ${color}`}
                      strokeWidth={3}
                      aria-hidden
                    />
                    {label}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
