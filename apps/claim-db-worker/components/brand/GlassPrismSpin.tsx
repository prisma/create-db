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

// The database: three separate round glass discs stacked on the vertical (y)
// axis with a gap between them, sized to fill the same box as the pentagon.
// 64 sides read as circles; only the rims are stroked, so the sides shade
// smoothly instead of showing facet lines. Screen y grows downward, so the
// first disc is the top one.
const DISC = { sides: 64, radius: 50, height: 28, gap: 12, count: 3 };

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

type Solid = {
  faces: V3[][];
  /**
   * Per face, the centre of the solid it belongs to, used to orient its
   * normal outward. The database's discs each have their own centre: from
   * the stack's centre, the inner caps of the outer discs would face inward.
   */
  centers: V3[];
  /** Which faces get the white edge stroke. */
  stroked: boolean[];
  /**
   * Precess instead of only spinning: a round solid turning on its own axis
   * looks still, so the tilt drifts slowly with the turn and the light moves
   * across the glass.
   */
  wobble: boolean;
};

const SHAPES: Record<"pentagon" | "database", () => Solid> = {
  pentagon: () => {
    const faces = makePentagon();
    return {
      faces,
      centers: faces.map((): V3 => [0, 0, 0]),
      stroked: faces.map(() => true),
      wobble: false,
    };
  },
  database: () => {
    const faces = makeDatabase();
    // per disc: top cap, bottom cap, then its sides
    const perDisc = 2 + DISC.sides;
    const { height, gap, count } = DISC;
    const total = count * height + (count - 1) * gap;
    const centers = faces.map((_, i): V3 => {
      const k = Math.floor(i / perDisc);
      return [0, -total / 2 + k * (height + gap) + height / 2, 0];
    });
    return { faces, centers, stroked: faces.map((_, i) => i % perDisc < 2), wobble: true };
  },
};

const WOBBLE_X = 0.14;
const WOBBLE_Z = 0.1;

function tilts(theta: number, wobble: boolean) {
  return wobble
    ? { x: TILT_X + WOBBLE_X * Math.sin(theta), z: TILT_Z + WOBBLE_Z * Math.cos(theta) }
    : { x: TILT_X, z: TILT_Z };
}

// Rotate Ry(theta) → Rx → Rz, project with perspective, shade by how much the
// face points at the viewer. Returns one entry per face.
function pose(faces: V3[][], centers: V3[], theta: number, tiltX = TILT_X, tiltZ = TILT_Z) {
  const sy = Math.sin(theta);
  const cyr = Math.cos(theta);
  const sx = Math.sin(tiltX);
  const cx = Math.cos(tiltX);
  const sz = Math.sin(tiltZ);
  const cz = Math.cos(tiltZ);

  const rotate = ([x, y, z]: V3): V3 => {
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
  };

  return faces.map((verts, f) => {
    const rot = verts.map(rotate);
    const [ox, oy, oz] = rotate(centers[f]);

    // Newell normal, oriented outward from the centre of the face's solid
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
    if (nx * (mx - ox) + ny * (my - oy) + nz * (mz - oz) < 0) {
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
  const { faces, centers, stroked, wobble } = useMemo(() => SHAPES[shape](), [shape]);
  const first = useMemo(() => {
    const t = tilts(initialAngle, wobble);
    return pose(faces, centers, initialAngle, t.x, t.z);
  }, [faces, centers, initialAngle, wobble]);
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
    const render = (theta: number) => {
      const t = tilts(theta, wobble);
      const posed = pose(faces, centers, theta, t.x, t.z);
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
    };
    const tick = (now: number) => {
      if (previous !== null) elapsedRef.current += now - previous;
      previous = now;
      render(initialAngle + (elapsedRef.current / 1000 / period) * Math.PI * 2);
      raf = requestAnimationFrame(tick);
    };
    const stopActivity = observeAnimationActivity(svg, (active) => {
      cancelAnimationFrame(raf);
      previous = null;
      if (active) raf = requestAnimationFrame(tick);
    });
    // Reduced motion switched on (even while off-screen or in a hidden tab):
    // go back to the first pose, as a fresh load would show. Leaving the
    // viewport only pauses.
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onMotionChange = () => {
      if (!media.matches) return;
      cancelAnimationFrame(raf);
      previous = null;
      elapsedRef.current = 0;
      render(initialAngle);
    };
    media.addEventListener("change", onMotionChange);
    return () => {
      stopActivity();
      media.removeEventListener("change", onMotionChange);
    };
  }, [faces, centers, period, initialAngle, wobble]);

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
              stroke={stroked[i] ? STROKE : "none"}
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
            />
          ))}
      </g>
    </svg>
  );
}
