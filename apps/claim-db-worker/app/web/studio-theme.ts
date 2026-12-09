import type { CSSProperties } from "react";

// The /web workspace (connect, schema, studio) takes its colours from Prisma
// Studio, which it embeds, so the tabs around Studio feel like the same tool.
// Values are from @prisma/studio-core 0.38.0 (dist/ui/index.css, light theme),
// which is on the Prisma brand palette: ink as the primary, paper on ink,
// the cool grey #F4F5F7 as the canvas, white cards, hairline #e5e5e5 borders,
// and square corners (6px, 12px for large surfaces, 3px for small controls).
export const STUDIO_THEME = {
  "--studio-ink": "#151515", // headings; Studio's --primary
  "--studio-fg": "#3a3b3c", // body and code text; Studio's --foreground
  "--studio-muted-fg": "#646567",
  "--studio-canvas": "#f4f5f7", // wells: the connection field, code blocks
  "--studio-muted": "#f5f5f5", // tracks and hovers
  "--studio-border": "#e5e5e5",
  "--studio-primary": "#151515",
  "--studio-primary-hover": "#2e2e2e",
  "--studio-primary-fg": "#f9faf5",
} as CSSProperties;
