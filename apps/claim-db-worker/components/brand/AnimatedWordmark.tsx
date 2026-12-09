"use client";

/* eslint-disable @next/next/no-img-element */
import { useEffect, useRef, useState } from "react";
import { motion, type Transition } from "framer-motion";
import { observeAnimationActivity } from "@/lib/animation-activity";
import { useReducedMotion } from "@/lib/use-reduced-motion";

// Ported from prisma.io (apps/site/src/components/brand/animated-wordmark.tsx).
// Two halves of the designer's PrismaFooter.svg (identical 725×158 viewBox):
// the solid-black letters, and the colour layer (prism stripes struck through
// the letters + the trailing rays). Splitting them lets the black word stay
// put while only the colour animates in.
const BLACK = "/logo/prisma-footer-black.svg";
const COLOR = "/logo/prisma-footer-color.svg";

// Reveal timing (seconds): sweep in from the right, hold, retreat, pause.
const IN = 1.0;
const HOLD = 4.5;
const OUT = 1.0;
const GAP = 1.2;
const DUR = IN + HOLD + OUT;

const HIDDEN = "inset(0 0 0 100%)";
const SHOWN = "inset(0 0 0 0%)";

// Footer wordmark: solid-black "Prisma" always visible; the prism stripes and
// trailing rays are revealed on top by a clipPath that sweeps in from the
// right (rays first, then the colour fills the letters leftward), holds, and
// retreats, looping. The loop runs only while the wordmark is on screen in a
// visible tab; with reduced motion (also when switched on while the page is
// open) the colour is shown in full and nothing moves.
export function AnimatedWordmark() {
  const reduce = useReducedMotion();
  const rootRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(false);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    return observeAnimationActivity(root, setActive);
  }, []);

  const animate = reduce
    ? { clipPath: SHOWN }
    : active
      ? { clipPath: [HIDDEN, SHOWN, SHOWN, HIDDEN] }
      : { clipPath: HIDDEN };

  const transition: Transition =
    !reduce && active
      ? {
          duration: DUR,
          times: [0, IN / DUR, (IN + HOLD) / DUR, 1],
          ease: [[0.22, 1, 0.36, 1], "linear", [0.5, 0, 0.9, 1]],
          repeat: Infinity,
          repeatDelay: GAP,
        }
      : { duration: 0 };

  return (
    <div ref={rootRef} className="relative w-full select-none" aria-hidden>
      {/* black letters, always visible */}
      <img src={BLACK} alt="" className="block w-full" draggable={false} />

      {/* colour (stripes + rays), clipped in from the right */}
      <motion.img
        src={COLOR}
        alt=""
        className="absolute inset-0 block w-full"
        initial={{ clipPath: HIDDEN }}
        animate={animate}
        transition={transition}
      />
    </div>
  );
}
