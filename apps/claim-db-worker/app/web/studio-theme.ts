import type { CSSProperties } from "react";

// The /web workspace (connect, schema, studio) is styled like Prisma Console,
// which embeds Studio, so the tabs around Studio feel like the same tool.
// Values were measured from console.prisma.io (December 2026) and match
// @prisma/studio-core 0.38.0, both on the Prisma brand palette: ink buttons,
// the grey-blue #F4F5F7 canvas for the chrome, an off-white inset panel with a
// warm hairline, white cards, 12px corners on surfaces and 6px on controls,
// and DM Sans / DM Mono (loaded in ./layout.tsx).
export const STUDIO_THEME = {
  "--studio-ink": "#1a1a19",
  "--studio-fg": "#1a1a19",
  "--studio-muted-fg": "#5d5d58",
  "--studio-canvas": "var(--cool-grey)", // #f4f5f7: chrome around the panel; code wells
  "--studio-sidebar-active": "#ececea", // the selected nav item
  "--studio-panel": "#fdfdfd", // the inset main panel
  "--studio-muted": "#f5f5f5", // tracks and hovers
  "--studio-border": "#e4e4de",
  "--studio-primary": "#1a1a19",
  "--studio-primary-hover": "#33332f",
  "--studio-primary-fg": "#ffffff",
  "--studio-font-sans": "var(--font-dm-sans), ui-sans-serif, system-ui, sans-serif",
  "--studio-font-mono": "var(--font-dm-mono), ui-monospace, Menlo, monospace",
  // Studio's own font variables, so the embedded Studio uses the same faces.
  "--font-family-sans": "var(--font-dm-sans), ui-sans-serif, system-ui, sans-serif",
  "--font-family-monospace": "var(--font-dm-mono), ui-monospace, Menlo, monospace",
} as CSSProperties;
