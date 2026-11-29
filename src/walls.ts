/**
 * Walls for the 3D view, worked out from the room shapes.
 *
 * Rooms are drawn onto a grid, grown by the wall thickness, and the rooms
 * themselves are taken away again. What is left is a band around every room.
 * Where two rooms sit close together (vacuum outlines stop short of walls)
 * their bands merge into one shared wall, and where rooms touch (a doorway,
 * an open-plan split) there is no wall at all.
 *
 * The band is traced back into rings (outer edges and holes) and simplified.
 */
import type { Point } from "./types.js";

/** Grid size the rooms are drawn on, in metres. */
const CELL_M = 0.05;

/** Wall pieces smaller than this many cells are dropped (specks). */
const MIN_PIECE_CELLS = 4;

/** Douglas–Peucker tolerance, in cells: straightens the grid's staircases. */
const SIMPLIFY_CELLS = 1;

/** Directions with y down, in clockwise order: right, down, left, up. */
const STEPS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

interface Grid {
  x0: number;
  y0: number;
  nx: number;
  ny: number;
  cells: Uint8Array;
}

/**
 * Wall rings around `shapes` (each shape is a list of rings, in metres).
 *
 * Fill the result with the even-odd rule: outer edges and holes alternate.
 * `thickness` is the wall's width in metres.
 */
export function wallRings(shapes: Point[][][], thickness: number): Point[][] {
  const rings = shapes.reduce<Point[][]>((all, shape) => all.concat(shape.filter((r) => r.length >= 3)), []);
  if (!rings.length || !(thickness > 0)) {
    return [];
  }
  const radius = Math.max(1, Math.round(thickness / CELL_M));
  const rooms = rasterize(rings, radius + 2);
  const grown = dilate(rooms, radius);
  const band = new Uint8Array(grown.length);
  for (let i = 0; i < band.length; i++) {
    band[i] = grown[i] && !rooms.cells[i] ? 1 : 0;
  }
  const wall: Grid = { ...rooms, cells: band };
  return traceRings(wall)
    .filter((ring) => Math.abs(signedArea(ring)) >= MIN_PIECE_CELLS)
    .map((ring) => simplifyRing(ring, SIMPLIFY_CELLS))
    .map((ring) => ring.map((p) => ({ x: rooms.x0 + p.x * CELL_M, y: rooms.y0 + p.y * CELL_M })));
}

/** Cells whose centres are inside any ring, with `margin` empty cells around. */
function rasterize(rings: Point[][], margin: number): Grid {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const ring of rings) {
    for (const p of ring) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  const x0 = minX - margin * CELL_M;
  const y0 = minY - margin * CELL_M;
  const nx = Math.ceil((maxX - minX) / CELL_M) + margin * 2;
  const ny = Math.ceil((maxY - minY) / CELL_M) + margin * 2;
  const cells = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) {
    const y = y0 + (j + 0.5) * CELL_M;
    for (const ring of rings) {
      const xs = crossings(ring, y).sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const first = Math.max(0, Math.ceil((xs[k]! - x0) / CELL_M - 0.5));
        const last = Math.min(nx - 1, Math.floor((xs[k + 1]! - x0) / CELL_M - 0.5));
        for (let i = first; i <= last; i++) {
          cells[j * nx + i] = 1;
        }
      }
    }
  }
  return { x0, y0, nx, ny, cells };
}

/** Where the ring's edges cross the horizontal line at `y`. */
function crossings(ring: Point[], y: number): number[] {
  const out: number[] = [];
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!;
    const b = ring[i]!;
    const spans = a.y > y !== b.y > y;
    if (spans) {
      out.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
    }
  }
  return out;
}

/** Grow the mask by a square of `radius` cells (rows, then columns). */
function dilate(grid: Grid, radius: number): Uint8Array {
  const { nx, ny, cells } = grid;
  const rows = new Uint8Array(cells.length);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      if (!cells[j * nx + i]) {
        continue;
      }
      const from = Math.max(0, i - radius);
      const to = Math.min(nx - 1, i + radius);
      for (let k = from; k <= to; k++) {
        rows[j * nx + k] = 1;
      }
    }
  }
  const out = new Uint8Array(cells.length);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      if (!rows[j * nx + i]) {
        continue;
      }
      const from = Math.max(0, j - radius);
      const to = Math.min(ny - 1, j + radius);
      for (let k = from; k <= to; k++) {
        out[k * nx + i] = 1;
      }
    }
  }
  return out;
}

/**
 * Trace the mask's edges into rings, in cell units.
 *
 * The filled side is always on the right of the walk, so outer edges come
 * out clockwise on screen and holes anticlockwise. Where two cells touch
 * only at a corner the walk turns right, keeping them as separate rings.
 */
function traceRings(grid: Grid): Point[][] {
  const { nx, ny, cells } = grid;
  const filled = (i: number, j: number) => i >= 0 && j >= 0 && i < nx && j < ny && cells[j * nx + i] === 1;
  const stride = nx + 1;
  // Outgoing edge directions (indexes into STEPS) per grid vertex.
  const out = new Map<number, number[]>();
  const add = (i: number, j: number, direction: number) => {
    const key = j * stride + i;
    const list = out.get(key);
    if (list) {
      list.push(direction);
    } else {
      out.set(key, [direction]);
    }
  };
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      if (!filled(i, j)) {
        continue;
      }
      if (!filled(i, j - 1)) {
        add(i, j, 0);
      }
      if (!filled(i + 1, j)) {
        add(i + 1, j, 1);
      }
      if (!filled(i, j + 1)) {
        add(i + 1, j + 1, 2);
      }
      if (!filled(i - 1, j)) {
        add(i, j + 1, 3);
      }
    }
  }

  const rings: Point[][] = [];
  while (out.size) {
    const start: number = out.keys().next().value!;
    let direction = out.get(start)![0]!;
    let vertex = start;
    const ring: Point[] = [];
    for (;;) {
      const dirs = out.get(vertex)!;
      dirs.splice(dirs.indexOf(direction), 1);
      if (!dirs.length) {
        out.delete(vertex);
      }
      ring.push({ x: vertex % stride, y: Math.floor(vertex / stride) });
      const step = STEPS[direction]!;
      vertex += step[0] + step[1] * stride;
      if (vertex === start) {
        break;
      }
      const choices = out.get(vertex);
      if (!choices) {
        break; // malformed mask; keep what there is
      }
      direction = nextDirection(direction, choices);
    }
    rings.push(dropCollinear(ring));
  }
  return rings;
}

/** At a vertex with several ways on, prefer a right turn, then straight, then left. */
function nextDirection(direction: number, choices: number[]): number {
  const right = (direction + 1) % 4;
  const left = (direction + 3) % 4;
  for (const candidate of [right, direction, left]) {
    if (choices.indexOf(candidate) !== -1) {
      return candidate;
    }
  }
  return choices[0]!;
}

/** Shoelace area, positive for clockwise-on-screen rings (y down). */
function signedArea(ring: Point[]): number {
  let total = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    total += ring[j]!.x * ring[i]!.y - ring[i]!.x * ring[j]!.y;
  }
  return total / 2;
}

function cross(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/** Remove points that sit on a straight line between their neighbours. */
function dropCollinear(ring: Point[]): Point[] {
  const out = ring.filter((p, i) => {
    const before = ring[(i + ring.length - 1) % ring.length]!;
    const after = ring[(i + 1) % ring.length]!;
    return cross(before, p, after) !== 0;
  });
  return out.length >= 3 ? out : ring;
}

function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Douglas–Peucker on an open polyline. */
function simplifyLine(points: Point[], tolerance: number): Point[] {
  const keep = points.map((_, i) => i === 0 || i === points.length - 1);
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length) {
    const [i0, i1] = stack.pop()!;
    let best = -1;
    let bestDistance = tolerance;
    for (let k = i0 + 1; k < i1; k++) {
      const d = distanceToSegment(points[k]!, points[i0]!, points[i1]!);
      if (d > bestDistance) {
        best = k;
        bestDistance = d;
      }
    }
    if (best >= 0) {
      keep[best] = true;
      stack.push([i0, best], [best, i1]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Douglas–Peucker on a closed ring. Never returns fewer than 3 points. */
function simplifyRing(ring: Point[], tolerance: number): Point[] {
  if (ring.length <= 4) {
    return ring;
  }
  // Split at the point farthest from the first, simplify both halves.
  let far = 0;
  let farDistance = -1;
  ring.forEach((p, k) => {
    const d = Math.hypot(p.x - ring[0]!.x, p.y - ring[0]!.y);
    if (d > farDistance) {
      far = k;
      farDistance = d;
    }
  });
  const first = simplifyLine(ring.slice(0, far + 1), tolerance);
  const second = simplifyLine(ring.slice(far).concat([ring[0]!]), tolerance);
  const result = first.slice(0, -1).concat(second.slice(0, -1));
  return result.length >= 3 ? result : ring;
}
