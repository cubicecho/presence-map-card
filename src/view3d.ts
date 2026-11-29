/**
 * The 3D view: the 2D map tilted in CSS 3D, with walls standing on it.
 *
 * No WebGL and no libraries. Each floor level is the card's own SVG, lifted
 * to its height, so targets, sensors and trackers work exactly as in 2D.
 * Each wall edge and each step between levels is a flat div turned upright.
 * The browser sorts the planes by depth.
 *
 * World space: x right and y down, as on the map, z up out of the floor.
 */
import { ringsPath } from "./geometry.js";
import type { Point } from "./types.js";

/** CSS pixels per metre inside the scene, before the camera's scale. */
export const PX_PER_M = 100;

/** Where the camera starts, and how far it can turn and zoom. */
export const CAMERA = {
  start: { yaw: -20, pitch: 50, zoom: 1 },
  minPitch: 0,
  maxPitch: 85,
  minZoom: 0.4,
  maxZoom: 5,
  /** Degrees turned per pixel dragged. */
  degreesPerPx: 0.4,
  /** How much of the scene the map fills at zoom 1. */
  fit: 0.7,
  /** Perspective distance, in scene widths. */
  perspective: 2,
};

/** Light falls from the top left of the map; walls facing away are darker. */
const LIGHT = { x: -0.6, y: -0.8 };
const SHADE = { min: 0.04, max: 0.34 };

/** Edges shorter than this are not drawn, in CSS pixels. */
const MIN_EDGE_PX = 0.5;

export interface Camera {
  /** Turn around the vertical axis, in degrees. */
  yaw: number;
  /** Tilt from straight down (0) towards the horizon, in degrees. */
  pitch: number;
  /** Scale on top of fitting the map to the card. */
  zoom: number;
}

/** One floor height: the SVG content drawn on it. */
export interface Level {
  /** Height above level 0, in metres. */
  offset: number;
  /** SVG markup (no `<svg>` element) in map metres. */
  svg: string;
}

/** Rings whose edges step up from the lowest floor to `offset`. */
export interface Step {
  offset: number;
  rings: Point[][];
}

export interface SceneInput {
  /** The map's view box in metres: what the 2D SVG would show. */
  box: { x: number; y: number; width: number; height: number };
  levels: Level[];
  /** Wall rings in metres (outer edges and holes, even-odd). */
  walls: Point[][];
  /** Where walls start and end, in metres above level 0. */
  wallBase: number;
  wallTop: number;
  steps: Step[];
}

const f = (n: number) => n.toFixed(3);
const px = (n: number) => `${n.toFixed(2)}px`;

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

/** The camera after dragging by `dx`, `dy` CSS pixels. */
export function orbit(camera: Camera, dx: number, dy: number): Camera {
  return {
    yaw: (camera.yaw + dx * CAMERA.degreesPerPx) % 360,
    pitch: clamp(camera.pitch - dy * CAMERA.degreesPerPx, CAMERA.minPitch, CAMERA.maxPitch),
    zoom: camera.zoom,
  };
}

/** The camera zoomed in by `factor` (below 1 zooms out). */
export function zoomBy(camera: Camera, factor: number): Camera {
  return { ...camera, zoom: clamp(camera.zoom * factor, CAMERA.minZoom, CAMERA.maxZoom) };
}

/** CSS transform for the world, given how much it scales to fit the scene. */
export function worldTransform(camera: Camera, fit: number): string {
  return `scale(${(fit * camera.zoom).toFixed(4)}) rotateX(${camera.pitch.toFixed(2)}deg) rotateZ(${camera.yaw.toFixed(2)}deg)`;
}

/** How much the world (in CSS pixels) scales to fit a scene of the given size. */
export function fitScale(world: { width: number; height: number }, scene: { width: number; height: number }): number {
  const fits = world.width > 0 && world.height > 0 && scene.width > 0 && scene.height > 0;
  if (!fits) {
    return 1;
  }
  return Math.min(scene.width / world.width, scene.height / world.height) * CAMERA.fit;
}

/** Darkness (0..1) of a wall running along `dx`, `dy`. */
function shade(dx: number, dy: number, length: number): number {
  const facing = Math.abs((-dy * LIGHT.x + dx * LIGHT.y) / length);
  return SHADE.max - (SHADE.max - SHADE.min) * facing;
}

/** An upright rectangle on edge a→b, from height z0 to z1 (metres). */
function quad(a: Point, b: Point, z0: number, z1: number, kind: string, box: SceneInput["box"]): string {
  const ax = (a.x - box.x) * PX_PER_M;
  const ay = (a.y - box.y) * PX_PER_M;
  const dx = (b.x - a.x) * PX_PER_M;
  const dy = (b.y - a.y) * PX_PER_M;
  const length = Math.hypot(dx, dy);
  const height = (z1 - z0) * PX_PER_M;
  const tooSmall = length < MIN_EDGE_PX || height < MIN_EDGE_PX;
  if (tooSmall) {
    return "";
  }
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  const dark = shade(dx, dy, length).toFixed(3);
  // rotateX(90deg) stands the div up: its height runs up from its top edge.
  return (
    `<div class="${kind}" style="width:${px(length)};height:${px(height)};` +
    `transform:translate3d(${px(ax)},${px(ay)},${px(z0 * PX_PER_M)}) rotateZ(${angle.toFixed(2)}deg) rotateX(90deg);` +
    `background-image:linear-gradient(rgba(0,0,0,${dark}),rgba(0,0,0,${dark}))"></div>`
  );
}

function ringQuads(rings: Point[][], z0: number, z1: number, kind: string, box: SceneInput["box"]): string {
  let out = "";
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      out += quad(ring[j]!, ring[i]!, z0, z1, kind, box);
    }
  }
  return out;
}

/** A flat SVG layer at `offset` metres up, covering the whole map. */
function layer(className: string, offset: number, box: SceneInput["box"], content: string): string {
  const viewBox = [box.x, box.y, box.width, box.height].map(f).join(" ");
  return (
    `<svg class="${className}" viewBox="${viewBox}" aria-hidden="true" ` +
    `style="width:${px(box.width * PX_PER_M)};height:${px(box.height * PX_PER_M)};transform:translateZ(${px(offset * PX_PER_M)})">` +
    `${content}</svg>`
  );
}

/** The scene's markup. The camera is applied afterwards (see worldTransform). */
export function sceneHtml(input: SceneInput): string {
  const { box } = input;
  const width = box.width * PX_PER_M;
  const height = box.height * PX_PER_M;
  const floors = input.levels.map((l) => layer("level", l.offset, box, l.svg)).join("");
  const steps = input.steps.map((s) => ringQuads(s.rings, input.wallBase, s.offset, "step", box)).join("");
  const walls = ringQuads(input.walls, input.wallBase, input.wallTop, "wall", box);
  const tops = input.walls.length
    ? layer("wall-tops", input.wallTop, box, `<path class="wall-top" fill-rule="evenodd" d="${ringsPath(input.walls)}"/>`)
    : "";
  return (
    `<div class="world" data-world data-width="${f(width)}" data-height="${f(height)}" ` +
    `style="width:${px(width)};height:${px(height)};margin-left:${px(-width / 2)};margin-top:${px(-height / 2)}">` +
    `${floors}${steps}${walls}${tops}</div>`
  );
}
