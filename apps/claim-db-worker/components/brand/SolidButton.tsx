import Link from "next/link";

// A solid ink button that reads as an object, not an effect: a near-black
// fill with a slight top-to-bottom falloff (--ink-raised, Eclipse's #2a2a2a, to
// brand --ink), a hairline darker edge, a 1px highlight along the top inside
// edge, and a soft offset shadow beneath. It never moves on hover; a tight
// ink glow comes up around the whole button, which reads on the white hero.
// On press it gives slightly.
// Nothing moves at rest.
//
// Sized as PrismButton's `lg` (57.5px tall), with a pixel of padding given
// back to the border, so it sits level with the outline pill beside it.
export function SolidButton({
  href,
  children,
  className = "",
}: {
  href: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Link
      href={href}
      className={`relative inline-flex items-center justify-center whitespace-nowrap rounded-full border border-black bg-[linear-gradient(180deg,var(--color-ink-raised)_0%,var(--color-ink)_100%)] px-[31px] py-[15px] text-[17px] font-semibold leading-[1.5] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.14),0_1px_2px_rgba(21,21,21,0.24),0_8px_20px_-8px_rgba(21,21,21,0.45),0_0_6px_0_rgba(21,21,21,0)] outline-none transition-[scale,box-shadow] duration-300 ease-out hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.14),0_1px_2px_rgba(21,21,21,0.24),0_8px_20px_-8px_rgba(21,21,21,0.45),0_0_6px_0_rgba(21,21,21,0.42)] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ink active:scale-[0.985] active:duration-75 motion-reduce:transition-none motion-reduce:active:scale-100 ${className}`}
    >
      {children}
    </Link>
  );
}
