"use client";

import Link from "next/link";
import { motion, useReducedMotion } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import { BurstFill } from "@/components/brand/BurstFill";
import { observeAnimationActivity } from "@/lib/animation-activity";

// Ported from prisma.io (apps/site/src/components/brand/prism-button.tsx):
// the same sizes, depth, glow drift, hover bloom, spring and prismatic burst.
// The site's console cta_click tracking is left out (this app has its own
// analytics); `external`, `reload` and `disabled` are local additions.

const SPECTRUM =
  "linear-gradient(85deg, #01d7e4 0%, #f3c306 25%, #f37a03 50%, #f43531 74%, #f00e5c 100%)";

// Fast-out curve shared by the hover effects: quick to arrive, soft to settle.
const EASE_OUT = [0.22, 1, 0.36, 1] as const;

const MotionLink = motion.create(Link);

const SIZES = {
  default: "px-6 py-3 text-[16px]",
  lg: "px-8 py-4 text-[17px]",
  sm: "px-[18px] py-[7px] text-[14px]",
} as const;

// The outline pill gives a pixel of padding back to its border on each axis,
// so its box matches the filled pill's at the same size.
const OUTLINE_SIZES = {
  default: "px-[22px] py-[11px] text-[16px]",
  lg: "px-[30px] py-[15px] text-[17px]",
  sm: "px-[17px] py-[6px] text-[14px]",
} as const;

type PrismButtonProps = {
  children: React.ReactNode;
  className?: string;
  href?: string;
  /** Open href in a new tab. */
  external?: boolean;
  /** Navigate with a full page load instead of client-side routing. */
  reload?: boolean;
  onClick?: React.MouseEventHandler<HTMLElement>;
  disabled?: boolean;
  type?: "button" | "submit";
  /** Stretch to the container's width, for card CTAs. Default is intrinsic. */
  fullWidth?: boolean;
  /** `lg` is for page heroes; `sm` for dense layouts like the /web navbar. */
  size?: keyof typeof SIZES;
};

const cx = (...classes: (string | false | undefined)[]) => classes.filter(Boolean).join(" ");

// The brand's primary CTA: a living spectrum glow that drifts at rest, and a
// prismatic burst that fills the button on hover. Reduced-motion safe.
export function PrismButton({
  children,
  className,
  href,
  external = false,
  reload = false,
  onClick,
  disabled = false,
  type = "button",
  fullWidth = false,
  size = "default",
}: PrismButtonProps) {
  const reduce = useReducedMotion();
  const [hover, setHover] = useState(false);
  const burstOn = hover && !reduce && !disabled;

  // The resting drift is a blurred layer re-composited every frame, so it
  // only runs while the button is on screen.
  const rootRef = useRef<HTMLSpanElement>(null);
  const [onScreen, setOnScreen] = useState(false);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    return observeAnimationActivity(root, setOnScreen);
  }, []);
  const drift = onScreen && !reduce;

  const buttonClass = cx(
    // Depth: a hairline of light along the top inside edge and a soft shadow
    // beneath, so the pill reads as an object, not a flat shape.
    "relative flex items-center justify-center overflow-hidden rounded-full bg-black shadow-[inset_0_1px_0_rgba(255,255,255,0.16),0_1px_2px_rgba(0,0,0,0.18),0_8px_20px_-10px_rgba(0,0,0,0.45)] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ink",
    disabled ? "cursor-not-allowed" : "cursor-pointer",
    SIZES[size],
    // Fills the wrapper, so a wrapper stretched by className (as on the
    // mobile hero) stretches the pill with its glow; intrinsic otherwise.
    "w-full"
  );

  // A barely-there lift on hover and a press on click, on a firm spring.
  const motionProps = {
    className: buttonClass,
    onClick,
    animate: { scale: burstOn ? 1.015 : 1 },
    whileTap: reduce || disabled ? undefined : { scale: 0.98 },
    transition: { type: "spring" as const, stiffness: 600, damping: 35 },
  };

  const inner = (
    <>
      {/* prismatic burst: erupts from the centre via an expanding radial reveal */}
      <BurstFill on={burstOn} />
      {/* relative z-10 keeps the label above the burst and glow layers */}
      <span className="relative z-10 inline-flex flex-nowrap items-center gap-2 whitespace-nowrap font-semibold leading-[1.5] text-white [&_svg]:inline-block [&_svg]:shrink-0">
        {children}
      </span>
    </>
  );

  let control: React.ReactNode;
  if (href && (external || reload)) {
    control = (
      <motion.a
        href={href}
        {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
        {...motionProps}
      >
        {inner}
      </motion.a>
    );
  } else if (href) {
    control = (
      <MotionLink href={href} {...motionProps}>
        {inner}
      </MotionLink>
    );
  } else {
    control = (
      <motion.button type={type} disabled={disabled} {...motionProps}>
        {inner}
      </motion.button>
    );
  }

  return (
    <span
      ref={rootRef}
      className={cx(
        "relative inline-flex items-center",
        fullWidth && "w-full",
        disabled && "opacity-50",
        className
      )}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {/* spectrum glow */}
      <span aria-hidden className="absolute inset-0 overflow-hidden rounded-full blur-[3.2px]">
        <motion.span
          className="absolute inset-y-0 block w-[240%]"
          style={{ backgroundImage: SPECTRUM }}
          animate={
            drift ? { x: ["0%", "-58%", "0%"], scaleY: burstOn ? 1.18 : 1 } : { x: "0%", scaleY: 1 }
          }
          transition={{
            // The settle-back must not inherit the loop's repeat.
            x: drift
              ? { duration: 7, repeat: Infinity, ease: "easeInOut" }
              : { duration: 0.6, ease: "easeOut" },
            scaleY: { duration: 0.2, ease: "easeOut" },
          }}
        />
      </span>
      {/* hover bloom */}
      <motion.span
        aria-hidden
        className="absolute inset-0 rounded-full blur-[10px]"
        style={{ backgroundImage: SPECTRUM }}
        initial={{ opacity: 0 }}
        animate={{ opacity: burstOn ? 0.5 : 0 }}
        transition={{ duration: burstOn ? 0.15 : 0.25, ease: EASE_OUT }}
      />
      {control}
    </span>
  );
}

// The outline pill's classes, for anything that should look like one (the
// hero's command snippet). Effects arrive fast and leave a little slower
// (150ms in, 250ms out), and the pill presses in on click.
export const OUTLINE_PILL =
  "spectrum-border flex items-center justify-center rounded-full border border-[#646567] transition-[border-color,transform] duration-[250ms] ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-transparent hover:duration-150 active:scale-[0.98] active:duration-75 motion-reduce:active:scale-100";

// Secondary pill: thin neutral border that reveals the moving spectrum
// gradient on hover.
export function PrismButtonOutline({
  children,
  className,
  href,
  external = false,
  reload = false,
  onClick,
  disabled = false,
  type = "button",
  fullWidth = false,
  size = "default",
}: PrismButtonProps) {
  const cls = cx(
    OUTLINE_PILL,
    "cursor-pointer disabled:cursor-not-allowed disabled:opacity-50",
    OUTLINE_SIZES[size],
    fullWidth && "w-full",
    className
  );
  const label = (
    <span className="inline-flex flex-nowrap items-center gap-2 whitespace-nowrap font-semibold leading-[1.5] text-foreground [&_svg]:inline-block [&_svg]:shrink-0">
      {children}
    </span>
  );

  if (href && (external || reload)) {
    return (
      <a
        href={href}
        onClick={onClick}
        className={cls}
        {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      >
        {label}
      </a>
    );
  }
  if (href) {
    return (
      <Link href={href} onClick={onClick} className={cls}>
        {label}
      </Link>
    );
  }
  return (
    <button type={type} onClick={onClick} disabled={disabled} className={cls}>
      {label}
    </button>
  );
}
