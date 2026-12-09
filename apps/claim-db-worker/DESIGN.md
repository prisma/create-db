---
name: create-db
description: Free, instant Prisma Postgres databases, in the browser or with npx create-db.
colors:
  ink: "#151515"
  ink-raised: "#2a2a2a"
  text-primary: "#3a3b3c"
  text-secondary: "#646567"
  paper: "#f9faf5"
  cool-grey: "#f4f5f7"
  hairline: "#e5e5e5"
  code-wash: "#f6f7f2"
  prism-cyan: "#01d7e4"
  prism-yellow: "#f3c306"
  prism-red: "#f34a60"
  workbench-ink: "#1a1a19"
  workbench-secondary: "#5d5d58"
  workbench-panel: "#fdfdfd"
  workbench-hairline: "#e4e4de"
  workbench-selected: "#ececea"
  workbench-fill: "#f5f5f5"
  temporary-badge: "#fff7e0"
  temporary-badge-text: "#7a4200"
typography:
  display:
    fontFamily: "Sora, sans-serif"
    fontSize: "clamp(2.25rem, 4vw, 3.5rem)"
    fontWeight: 500
    lineHeight: 1.05
    letterSpacing: "normal"
  body:
    fontFamily: "Inter, sans-serif"
    fontSize: "1rem"
    fontWeight: 380
    lineHeight: 1.6
  workbench-title:
    fontFamily: "DM Sans, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 500
    lineHeight: 1.4
  workbench-body:
    fontFamily: "DM Sans, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.43
  workbench-label:
    fontFamily: "DM Mono, monospace"
    fontSize: "11.66px"
    fontWeight: 400
    letterSpacing: "1.1px"
  code:
    fontFamily: "DM Mono, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.65
rounded:
  hairline: "3px"
  control: "6px"
  surface: "12px"
  showroom-panel: "24px"
  pill: "9999px"
spacing:
  frame-inset: "8px"
  card-padding: "16px"
  panel-padding: "40px"
  site-gutter: "64px"
components:
  button-solid:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    rounded: "{rounded.pill}"
    height: "36px"
    padding: "0 16px"
  button-workbench-primary:
    backgroundColor: "{colors.workbench-ink}"
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    height: "36px"
    padding: "0 14px"
  button-workbench-outline:
    backgroundColor: "#ffffff"
    textColor: "{colors.workbench-ink}"
    rounded: "{rounded.control}"
    height: "36px"
    padding: "0 12px"
  workbench-tab:
    textColor: "{colors.workbench-secondary}"
    rounded: "{rounded.control}"
    height: "32px"
    padding: "0 12px"
  workbench-tab-selected:
    backgroundColor: "{colors.workbench-selected}"
    textColor: "{colors.workbench-ink}"
  workbench-card:
    backgroundColor: "#ffffff"
    rounded: "{rounded.surface}"
    padding: "16px"
  code-well:
    backgroundColor: "{colors.cool-grey}"
    textColor: "{colors.workbench-ink}"
    typography: "{typography.code}"
    rounded: "{rounded.control}"
  status-badge:
    backgroundColor: "{colors.temporary-badge}"
    textColor: "{colors.temporary-badge-text}"
    typography: "{typography.workbench-label}"
    rounded: "{rounded.hairline}"
---

# Design System: create-db

## Overview

**Creative North Star: "Showroom and workbench"**

create-db has two rooms. The showroom is everything a visitor sees before they have a database: the home page and the claim, success and error pages. It is prisma.io: Sora headlines, Inter text, the ink-and-paper surface, the cyan, yellow and red spectrum, wrapped panels with a spectral wash. Its job is to make "get a free database" feel instant and trustworthy.

The workbench is `/web`: Connect, Schema and Studio. Once someone has a database they are working, so it follows Prisma Console and Studio: DM Sans and DM Mono, a grey-blue frame, an off-white panel, white cards with small mono labels, ink buttons, nothing moving that doesn't carry information. The site navbar sits above the workbench but belongs to the showroom (Inter, the logo exactly where prisma.io puts it).

Controls are solid and still. Depth is layered and flat at rest.

**Key Characteristics:**
- Two type systems on purpose: marketing (Sora, Inter) and workbench (DM Sans, DM Mono), split at the navbar.
- One accent family, the prism spectrum, used sparingly; ink does the work.
- Tonal layering (grey frame, off-white panel, white card, grey well) instead of shadows.
- Secrets handled visibly: masked credentials, real values on copy.

## Colors

Ink and paper carry everything; the prism colours are accents, and the workbench uses Console's measured neutrals.

### Primary
- **Brand Ink** (#151515): showroom text for headings, the solid buttons' base, focus outlines on marketing pages.
- **Workbench Ink** (#1a1a19): Console's ink. Workbench headings, code, the primary Copy button, focus rings, the selected-tab text.

### Secondary
- **Prism Cyan** (#01d7e4), **Prism Yellow** (#f3c306), **Prism Red** (#f34a60): the spectrum. Showroom washes, rays and the PrismButton glow; in the workbench only small signals (the clock's centre, the key icon, text selection in cyan-200).

### Neutral
- **Text Primary** (#3a3b3c) and **Text Secondary** (#646567): showroom body and supporting text.
- **Workbench Secondary** (#5d5d58): workbench supporting text, mono labels, idle tabs.
- **Paper** (#f9faf5): text on ink buttons in the showroom.
- **Cool Grey** (#f4f5f7, `--cool-grey`): the brand's preferred light background. The workbench frame and every code well.
- **Workbench Panel** (#fdfdfd): the off-white inset panel each tab renders in.
- **Workbench Selected** (#ececea): the selected tab and the countdown pill.
- **Hairline** (#e5e5e5) and **Workbench Hairline** (#e4e4de): borders and dividers, showroom and workbench.
- **Ink Raised** (#2a2a2a, `--ink-raised`): the top of the solid buttons' falloff.

### Named Rules
**The Two Rooms Rule.** Showroom surfaces use the site tokens in `app/globals.css`; workbench surfaces use `app/web/studio-theme.ts`. Never mix them inside one component.
**The No Stray Hex Rule.** A colour is defined once, as a token. Components reference it; they don't restate it.

## Typography

**Display Font:** Sora (showroom headings)
**Body Font:** Inter at weight 380 (showroom text, the navbar)
**Workbench Fonts:** DM Sans for text, DM Mono for code, labels and numbers (loaded only on `/web`)

**Character:** Sora and Inter are prisma.io's voice, open and confident. DM Sans and DM Mono are Console's: compact, even, made for reading values.

### Hierarchy
- **Display** (Sora 500, clamp(2.25rem, 4vw, 3.5rem), 1.05): the home and state-page headlines.
- **Workbench Title** (DM Sans 500, 20px, 28px line): one per workbench section ("Connect to your database", "Set up your app").
- **Workbench Body** (DM Sans 400, 14px): descriptions, step titles, buttons.
- **Workbench Label** (DM Mono 400, 11.66px, 1.1px tracking, uppercase): card headers ("CONNECTION STRING"), the TEMPORARY badge.
- **Code** (DM Mono 400, 13px, 1.65): commands, connection strings, the countdown.

### Named Rules
**The Navbar Belongs To The Showroom Rule.** The site navbar stays in Inter even above the workbench. Decided, not drift.
**The Mono Means Values Rule.** DM Mono is for code, data and labels, never for decoration.

## Layout

The site header copies prisma.io's resting header exactly: max width 96rem, side padding 40px / 64px / 48px / 64px at phone / sm / lg / xl, 20px (28px from sm) from the top, 64px (72px) tall. The logo is 110 × 28px at x 41 / 65 / 49 / 65px. The workbench frame aligns to the same edges from 640px up and keeps an 8px gutter on phones.

Inside the workbench: an 8px frame inset (6px on phones), a bar of tabs and status, then the panel (16px padding on phones, 32px from sm, 40px horizontal from lg). Sections are separated by 40px; steps by hairlines.

Touch targets are at least 44px on coarse pointers (`pointer-coarse:`) without changing the desktop layout.

## Elevation & Depth

Layered, flat at rest. Depth comes from tone: grey frame, off-white panel, white card, grey code well, each edged by a hairline. Shadows are faint and ambient and never carry structure. Glows appear only on hover.

### Shadow Vocabulary
- **Panel** (`box-shadow: 0 1px 2px rgba(0,0,0,0.05)`): the workbench panel and loading panel.
- **Card** (`box-shadow: 0 0 0 1px #e4e4de, 0 1px 2px rgba(0,0,0,0.04)`): workbench cards; the ring is the edge.
- **Popover** (`box-shadow: 0 1px 2px rgba(21,21,21,0.06), 0 12px 32px -12px rgba(21,21,21,0.3)`): the claim-link popover.
- **Solid button glow** (`0 0 6px 0 rgba(21,21,21,0.42)` on hover): the tight ink glow that hugs the Claim and Create buttons.

### Named Rules
**The Flat At Rest Rule.** Nothing is lifted at rest; state (hover, open) is what raises it.

## Shapes

Square-ish in the workbench, round in the showroom. Workbench surfaces (frame, panel, cards) use 12px corners; controls, fields and wells 6px; the smallest controls 3px. Showroom panels use 24px; showroom buttons are full pills. The first card under a tab never repeats the tab's corner: panels are fully rounded inside the frame.

## Components

### Buttons
- **Solid (showroom and navbar):** a pill of ink falling off from Ink Raised to Ink, a black hairline edge, a white highlight along the top, a soft shadow beneath. It never moves; on hover a tight ink glow comes up. Home "Create a database" (57.5px) and the navbar Claim (36px, where prisma.io's Get Started sits).
- **PrismButton (showroom only):** the spectrum-glow CTA from prisma.io, for state pages.
- **Workbench primary:** ink fill, white text, 6px corners, 36px (44px on touch). The connection string's Copy.
- **Workbench outline:** white, hairline border, 6px corners. Show/Hide, New database.

### Split Claim button
The navbar's one action. "Claim database" opens the claim page; the end section, behind a hairline divider, copies the claim link. Its popover opens after a 180ms rest (or on keyboard focus), stays open while the pointer moves into it, closes 220ms after leaving, on tab-away or Escape, and keeps one size when it says "Copied to clipboard". It shows the full link, selectable in one click.

### Cards
White, 12px corners, a hairline ring. A header row holds a mono label and, on the right, one control or note.

### Code wells
Cool grey, 6px corners, DM Mono 13px. A copy button in its own column (long lines scroll beside it). Copy names say what they copy ("Copy: Install Prisma"). Credentials are masked on screen and copied in full.

### Navigation (workbench tabs)
Short labels (Connect, Schema, Studio) with icons, on the grey frame. Idle in Workbench Secondary; selected filled Workbench Selected in Workbench Ink. 32px tall, 44px on touch.

### Status
A TEMPORARY badge (yellow-50 with yellow-800 text, mono label), then a small clock whose hand sweeps once a minute, "Deleted in" and the countdown in a flat grey pill. Changed digits fade up gently (0.9s); everything is still under reduced motion. The exact deletion time is in its tooltip.

## Do's and Don'ts

### Do:
- **Do** take workbench colours from `app/web/studio-theme.ts` and showroom colours from `app/globals.css`.
- **Do** keep the navbar's logo at prisma.io's position and size (110 × 28px).
- **Do** mask credentials on screen and copy the real value.
- **Do** give every repeated control a distinct accessible name.
- **Do** make touch targets 44px on coarse pointers.

### Don't:
- **Don't** put Inter or Sora inside the workbench, or DM Sans in the showroom.
- **Don't** animate controls at rest; motion carries information (the countdown) or responds to state.
- **Don't** make information look like a button: values sit in flat fills, controls have borders or ink.
- **Don't** restate a token's hex in a component.
