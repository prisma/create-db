import Link from "next/link";

// A solid ink button that reads as an object, not an effect: a near-black
// fill with a slight top-to-bottom falloff (Eclipse's #2a2a2a to brand ink
// #151515), a hairline darker edge, a 1px highlight along the top inside
// edge, and a soft offset shadow beneath. It never moves on hover; a white
// glow comes up around the whole button: a crisp white ring, a faint ink
// hairline outside it so the white reads against the near-white hero, and
// a soft white halo beyond. On press it gives slightly.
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
      className={`relative inline-flex items-center justify-center whitespace-nowrap rounded-full border border-black bg-[linear-gradient(180deg,#2a2a2a_0%,#151515_100%)] px-[31px] py-[15px] text-[17px] font-semibold leading-[1.5] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.14),0_0_0_0_rgba(255,255,255,0),0_0_0_0_rgba(21,21,21,0),0_1px_2px_rgba(21,21,21,0.24),0_8px_20px_-8px_rgba(21,21,21,0.45),0_0_0_0_rgba(255,255,255,0)] outline-none transition-[scale,box-shadow] duration-300 ease-out hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.14),0_0_0_3px_rgba(255,255,255,1),0_0_0_4px_rgba(21,21,21,0.1),0_1px_2px_rgba(21,21,21,0.24),0_8px_20px_-8px_rgba(21,21,21,0.45),0_0_28px_10px_rgba(255,255,255,1)] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ink active:scale-[0.985] active:duration-75 motion-reduce:transition-none motion-reduce:active:scale-100 ${className}`}
    >
      {children}
    </Link>
  );
}
