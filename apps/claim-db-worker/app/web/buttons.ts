// The workspace's buttons, as in Prisma Console: 32px tall with 6px corners
// (44px on touch screens). Each needs --studio-* from STUDIO_THEME above it.
const base =
  "flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--studio-primary) disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:h-11";

export const button = {
  /** The main action: ink. */
  primary: `${base} bg-(--studio-primary) text-(--studio-primary-fg) hover:bg-(--studio-primary-hover)`,
  /** A second action: white with a hairline. */
  secondary: `${base} border border-(--studio-border) bg-white text-(--studio-ink) hover:bg-(--studio-muted)`,
  /** A minor action: text only. */
  ghost: `${base} text-(--studio-muted-fg) hover:bg-(--studio-muted) hover:text-(--studio-ink)`,
  /** An action that deletes data. */
  danger: `${base} bg-prism-red-600 text-white hover:bg-prism-red-700`,
};
