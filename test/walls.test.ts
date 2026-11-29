import { describe, expect, it } from "vitest";

import { pointInRing } from "../src/geometry.js";
import type { Point } from "../src/types.js";
import { wallRings } from "../src/walls.js";

function box(x: number, y: number, width: number, height: number): Point[][] {
  return [
    [
      { x, y },
      { x: x + width, y },
      { x: x + width, y: y + height },
      { x, y: y + height },
    ],
  ];
}

/** Even-odd: inside the walls when inside an odd number of rings. */
function inWall(rings: Point[][], p: Point): boolean {
  return rings.filter((r) => pointInRing(p, r)).length % 2 === 1;
}

describe("wallRings", () => {
  it("puts a band of the wall thickness around one room", () => {
    const rings = wallRings([box(0, 0, 4, 3)], 0.1);
    expect(rings).toHaveLength(2); // outer edge and the room-shaped hole
    expect(inWall(rings, { x: 2, y: 1.5 })).toBe(false);
    expect(inWall(rings, { x: 2, y: -0.05 })).toBe(true);
    expect(inWall(rings, { x: 4.05, y: 1.5 })).toBe(true);
    expect(inWall(rings, { x: 2, y: -0.2 })).toBe(false);
  });

  it("merges the gap between close rooms into one shared wall", () => {
    const rings = wallRings([box(0, 0, 3, 3), box(3.15, 0, 3, 3)], 0.1);
    expect(rings).toHaveLength(3); // one outer edge, two room holes
    expect(inWall(rings, { x: 3.075, y: 1.5 })).toBe(true);
  });

  it("leaves no wall where rooms touch", () => {
    const rings = wallRings([box(0, 0, 3, 3), box(3, 0, 3, 3)], 0.1);
    expect(inWall(rings, { x: 3, y: 1.5 })).toBe(false);
  });

  it("returns nothing without rooms", () => {
    expect(wallRings([], 0.1)).toEqual([]);
  });
});
