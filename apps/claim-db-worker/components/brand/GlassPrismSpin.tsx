"use client";

import { useEffect, useMemo, useRef } from "react";
import { observeAnimationActivity } from "@/lib/animation-activity";

// Ported from prisma.io (apps/site/src/components/brand/glass-prism-spin.tsx
// and the pentagon from glass-prism.tsx). Keep the camera, tilt and shading
// in step with the site. The "database" shape is local: the same glass,
// cut as three stacked discs.

type V3 = [number, number, number];

// Traced from the approved brand asset (Figma "any shape" pentagon).
const PENTAGON: [number, number][] = [
  [70, 32],
  [139, 44],
  [149.5, 112],
  [87, 143],
  [38, 94],
];

const DEPTH = 80;
const CAMERA = 620;
const TILT_X = -0.32;
const TILT_Z = 0.12;

// White glass over the saturated spectrum bloom behind it.
const RGB = "255,255,255";
const STROKE = "rgba(255,255,255,0.6)";
const BASE = 0.14;
const RANGE = 0.3;

// The outline centred on its centroid and extruded along z into the solid's
// faces: front, back, then one wall per edge.
function makePentagon(): V3[][] {
  const cx = PENTAGON.reduce((s, p) => s + p[0], 0) / PENTAGON.length;
  const cy = PENTAGON.reduce((s, p) => s + p[1], 0) / PENTAGON.length;
  const pts = PENTAGON.map(([x, y]) => [x - cx, y - cy] as const);
  const faces: V3[][] = [
    pts.map(([x, y]) => [x, y, -DEPTH / 2]),
    pts.map(([x, y]) => [x, y, DEPTH / 2]),
  ];
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length;
    faces.push([
      [pts[i][0], pts[i][1], -DEPTH / 2],
      [pts[j][0], pts[j][1], -DEPTH / 2],
      [pts[j][0], pts[j][1], DEPTH / 2],
      [pts[i][0], pts[i][1], DEPTH / 2],
    ]);
  }
  return faces;
}

// The database: three separate 10-sided glass discs stacked on the vertical
// (y) axis with a gap between them, sized to fill the same box as the
// pentagon. Ten sides keep the faceted look of the prism and let the turn
// read (a smooth cylinder spinning on its axis would look still). Screen y
// grows downward, so the first disc is the top one.
const DISC = { sides: 10, radius: 50, height: 28, gap: 12, count: 3 };

function makeDatabase(): V3[][] {
  const { sides, radius, height, gap, count } = DISC;
  const total = count * height + (count - 1) * gap;
  const ring = (y: number): V3[] =>
    Array.from({ length: sides }, (_, i) => {
      const a = (i / sides) * Math.PI * 2;
      return [Math.cos(a) * radius, y, Math.sin(a) * radius];
    });
  const faces: V3[][] = [];
  for (let k = 0; k < count; k++) {
    const top = -total / 2 + k * (height + gap);
    const T = ring(top);
    const B = ring(top + height);
    faces.push(T, B.slice().reverse());
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      faces.push([T[i], T[j], B[j], B[i]]);
    }
  }
  return faces;
}

const SHAPES = { pentagon: makePentagon, database: makeDatabase } as const;

// Rotate Ry(theta) → Rx → Rz, project with perspective, shade by how much the
// face points at the viewer. Returns one entry per face.
function pose(faces: V3[][], theta: number) {
  const sy = Math.sin(theta);
  const cyr = Math.cos(theta);
  const sx = Math.sin(TILT_X);
  const cx = Math.cos(TILT_X);
  const sz = Math.sin(TILT_Z);
  const cz = Math.cos(TILT_Z);

  return faces.map((verts) => {
    const rot = verts.map(([x, y, z]): V3 => {
      let X = x * cyr + z * sy;
      let Z = -x * sy + z * cyr;
      let Y = y;
      const Y2 = Y * cx - Z * sx;
      Z = Y * sx + Z * cx;
      Y = Y2;
      const X2 = X * cz - Y * sz;
      Y = X * sz + Y * cz;
      X = X2;
      return [X, Y, Z];
    });

    // Newell normal, oriented outward from the solid's centre
    let nx = 0;
    let ny = 0;
    let nz = 0;
    let mx = 0;
    let my = 0;
    let mz = 0;
    for (let i = 0; i < rot.length; i++) {
      const [x1, y1, z1] = rot[i];
      const [x2, y2, z2] = rot[(i + 1) % rot.length];
      nx += (y1 - y2) * (z1 + z2);
      ny += (z1 - z2) * (x1 + x2);
      nz += (x1 - x2) * (y1 + y2);
      mx += x1 / rot.length;
      my += y1 / rot.length;
      mz += z1 / rot.length;
    }
    if (nx * mx + ny * my + nz * mz < 0) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    const facing = Math.max(0, -nz / (Math.hypot(nx, ny, nz) || 1));

    const points = rot
      .map(([X, Y, Z]) => {
        const s = CAMERA / (CAMERA + Z);
        return `${(X * s).toFixed(2)},${(Y * s).toFixed(2)}`;
      })
      .join(" ");

    return { points, facing, depth: mz };
  });
}

const fill = (facing: number) => `rgba(${RGB},${(BASE + RANGE * facing).toFixed(3)})`;

// The glass prism (or database) as a true 3D solid, slowly turning. It pauses off-screen,
// in hidden tabs and under reduced motion (where it holds its first pose).
export function GlassPrismSpin({
  shape = "pentagon",
  period = 50,
  initialAngle = 0.9,
  className = "",
}: {
  shape?: keyof typeof SHAPES;
  /** seconds per full revolution */
  period?: number;
  /** starting angle in radians, also the static reduced-motion pose */
  initialAngle?: number;
  className?: string;
}) {
  const faces = useMemo(() => SHAPES[shape](), [shape]);
  const first = useMemo(() => pose(faces, initialAngle), [faces, initialAngle]);
  const groupRef = useRef<SVGGElement>(null);
  const elapsedRef = useRef(0);

  useEffect(() => {
    const group = groupRef.current;
    const svg = group?.ownerSVGElement;
    if (!group || !svg) return;
    const polys: SVGPolygonElement[] = [];
    group.querySelectorAll("polygon").forEach((p) => {
      polys[Number(p.dataset.i)] = p;
    });

    let raf = 0;
    let previous: number | null = null;
    const tick = (now: number) => {
      if (previous !== null) elapsedRef.current += now - previous;
      previous = now;
      const theta = initialAngle + (elapsedRef.current / 1000 / period) * Math.PI * 2;
      const posed = pose(faces, theta);
      posed.forEach(({ points, facing }, i) => {
        polys[i].setAttribute("points", points);
        polys[i].setAttribute("fill", fill(facing));
      });
      // painter's order: farthest faces first; only move faces that changed
      const order = posed.map(({ depth }, i) => [depth, i] as const).sort((a, b) => b[0] - a[0]);
      order.forEach(([, i], index) => {
        if (group.children[index] !== polys[i]) {
          group.insertBefore(polys[i], group.children[index] ?? null);
        }
      });
      raf = requestAnimationFrame(tick);
    };
    return observeAnimationActivity(svg, (active) => {
      cancelAnimationFrame(raf);
      previous = null;
      if (active) raf = requestAnimationFrame(tick);
    });
  }, [faces, period, initialAngle]);

  return (
    <svg
      aria-hidden
      viewBox="-90 -90 180 180"
      className={`pointer-events-none absolute ${className}`}
    >
      <g ref={groupRef}>
        {first
          .map((f, i) => [f, i] as const)
          .sort((a, b) => b[0].depth - a[0].depth)
          .map(([f, i]) => (
            <polygon
              key={i}
              data-i={i}
              points={f.points}
              fill={fill(f.facing)}
              stroke={STROKE}
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
            />
          ))}
      </g>
    </svg>
  );
}
