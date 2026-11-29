/**
 * <presence-map-card>: draws each configured area as a box and plots the
 * targets its sensors report.
 *
 * The SVG skeleton (areas, sensors, one hidden dot per target) is rebuilt
 * only when it would look different. Sensor updates, which can arrive
 * several times a second, just move the dots.
 *
 * With `map_fusion` set, area shapes come from the Map Fusion integration
 * (see mapfusion.ts) and update when it pushes a new map.
 *
 * The 3D view (view3d.ts) draws the same per-area SVG on one layer per floor
 * height, with walls around the rooms (walls.ts). The camera is applied as a
 * style after each render, so turning it never rebuilds the markup.
 */
import { DEFAULT_AREA_SIZE, normalizeConfig, type CardConfig, type MapView } from "./config.js";
import { escapeHtml } from "./dom.js";
import {
  extendBounds,
  fovPath,
  insideArea,
  insidePolygons,
  mapBounds,
  ringsPath,
  sensorOrigin,
  sensorToMap,
} from "./geometry.js";
import {
  FusedMapSubscription,
  mapFusionInstalled,
  resolveAreas,
  type FusedDoc,
  type MapArea,
  type ResolvedMap,
} from "./mapfusion.js";
import { getDriver } from "./sensors/registry.js";
import { trackerLocation, trackerName } from "./trackers/bermuda.js";
import { STYLES } from "./styles.js";
import type { Hass, Point } from "./types.js";
import {
  CAMERA,
  fitScale,
  orbit,
  sceneHtml,
  worldTransform,
  zoomBy,
  type Camera,
  type Level,
  type SceneInput,
} from "./view3d.js";
import { wallRings } from "./walls.js";

const PALETTE = ["#03a9f4", "#ff9800", "#4caf50", "#e91e63", "#9c27b0", "#009688"];
/** Kept apart from PALETTE so tracker rings don't read as sensor colours. */
const TRACKER_PALETTE = ["#e91e63", "#8bc34a", "#ffc107", "#3f51b5", "#ff5722", "#00bcd4", "#795548"];

/** Per-area layout the tracker rings are placed from. */
interface LabelBox {
  x: number;
  y: number;
  font: number;
  ring: number;
  right: number;
  name: string;
}

/** One area's markup, before it is put on the 2D map or a 3D floor level. */
interface AreaLayer {
  /** Floor height in metres (3D). */
  offset: number;
  defs: string;
  area: string;
  overlays: string[];
  dots: string[];
}

/** Map metres covered by the drawing, with padding: the SVG view box. */
interface ViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Height of the 3D scene as a share of its width, in percent. */
const SCENE_HEIGHT = { min: 55, max: 100 };

/** Zoom per pixel of Ctrl + wheel (trackpad pinch sends the same). */
const WHEEL_ZOOM_PER_PX = 0.002;

/** What the view button says, and which view it switches to. */
const VIEW_TOGGLE: Record<MapView, { next: MapView; label: string; title: string }> = {
  "2d": { next: "3d", label: "3D", title: "Show the 3D view" },
  "3d": { next: "2d", label: "2D", title: "Show the 2D view" },
};

/** Map Fusion areas use their outline; card areas their box. */
function outline(area: MapArea): Point[][] {
  if (area.polygons) {
    return area.polygons;
  }
  const { x, y, width, height } = area;
  return [
    [
      { x, y },
      { x: x + width, y },
      { x: x + width, y: y + height },
      { x, y: y + height },
    ],
  ];
}

function prettify(id: string): string {
  return id.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export class PresenceMapCard extends HTMLElement {
  private config?: CardConfig;
  private hassObj?: Hass;
  private root: ShadowRoot;
  private lastHtml = "";
  private error: string | null = null;
  private labels: LabelBox[] = [];
  private fused: FusedDoc | null = null;
  private fusedError: string | null = null;
  private resolved: ResolvedMap | null = null;
  /** The view picked with the card's button; null follows the config. */
  private chosenView: MapView | null = null;
  private camera: Camera = { ...CAMERA.start };
  /** Pointers down on the 3D scene, for dragging and pinching. */
  private pointers = new Map<number, Point>();
  /** Walls are worked out once per set of room shapes. */
  private wallCache: { key: string; rings: Point[][] } | null = null;
  private resizeObserver: { disconnect(): void } | null = null;
  private readonly onResize = () => this.applyCamera();
  private subscription = new FusedMapSubscription((doc, error) => {
    this.fused = doc;
    this.fusedError = error;
    this.render();
  });

  constructor() {
    super();
    this.root = this.attachShadow({ mode: "open" });
    this.listen();
  }

  static getConfigElement(): HTMLElement {
    return document.createElement("presence-map-card-editor");
  }

  static getStubConfig(hass?: Hass): Record<string, unknown> {
    if (mapFusionInstalled(hass)) return { map_fusion: true, areas: [] };
    const first = hass && hass.areas ? Object.keys(hass.areas)[0] : undefined;
    return {
      areas: first ? [{ area: first, x: 0, y: 0, ...DEFAULT_AREA_SIZE, sensors: [] }] : [],
    };
  }

  setConfig(config: unknown): void {
    // Throwing makes Lovelace show its own error card with this message.
    const next = normalizeConfig(config);
    const viewChanged = !this.config || this.config.view !== next.view;
    if (viewChanged) {
      this.chosenView = null;
    }
    this.config = next;
    this.syncSubscription();
    this.render();
  }

  set hass(hass: Hass) {
    this.hassObj = hass;
    this.syncSubscription();
    this.render();
  }

  get hass(): Hass | undefined {
    return this.hassObj;
  }

  getCardSize(): number {
    const b = this.config ? this.bounds(this.mapAreas(this.config)) : null;
    if (!b) return 2;
    const ratio = (b.maxY - b.minY) / Math.max(0.1, b.maxX - b.minX);
    return Math.min(12, Math.max(2, Math.round(1 + ratio * 6)));
  }

  connectedCallback(): void {
    this.syncSubscription();
    this.render();
    this.watchSize();
  }

  disconnectedCallback(): void {
    this.subscription.stop();
    this.pointers.clear();
    window.removeEventListener("resize", this.onResize);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
  }

  /** The view being shown: the button's choice, else the config's. */
  private view(config: CardConfig): MapView {
    return this.chosenView || config.view;
  }

  private syncSubscription(): void {
    if (!this.isConnected) return;
    const mf = this.config && this.config.map_fusion;
    this.subscription.update(this.hassObj, !!mf, mf ? mf.variant : "traced");
  }

  /** The areas to draw, with Map Fusion shapes applied. */
  private mapAreas(config: CardConfig): ResolvedMap {
    return resolveAreas(config, this.fused);
  }

  private bounds(resolved: ResolvedMap) {
    let b = mapBounds(resolved.areas);
    for (const rings of resolved.rooms) b = extendBounds(b, rings);
    return b;
  }

  // -- rendering --------------------------------------------------------

  private render(): void {
    if (!this.config) return;
    let html: string;
    try {
      this.resolved = this.mapAreas(this.config);
      html = this.template(this.config, this.resolved);
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      html = `<style>${STYLES}</style><ha-card><div class="error">${escapeHtml(this.error)}</div></ha-card>`;
    }
    if (html !== this.lastHtml) {
      this.lastHtml = html;
      this.root.innerHTML = html;
    }
    if (!this.error && this.resolved) {
      this.updateTargets(this.config, this.resolved.areas);
      this.updateTrackers(this.config, this.resolved.areas);
      this.applyCamera();
    }
  }

  private areaName(id: string, override?: string): string {
    if (override) return override;
    const a = this.hassObj && this.hassObj.areas ? this.hassObj.areas[id] : undefined;
    return a ? a.name : prettify(id);
  }

  private emptyText(config: CardConfig): string {
    if (!config.map_fusion) return "Add an area in the card editor to start the map.";
    if (this.fusedError) return this.fusedError;
    if (!this.fused) return "Loading the Map Fusion map…";
    return "Map Fusion has no rooms to show yet. Link your vacuum's rooms to areas, or place areas in Map Fusion.";
  }

  /** Problems and areas that aren't on the map, shown under it. */
  private notices(config: CardConfig, resolved: ResolvedMap): string {
    const lines: string[] = [];
    if (this.fusedError) lines.push(this.fusedError);
    if (resolved.problem) lines.push(resolved.problem);
    if (resolved.missing.length) {
      const names = resolved.missing.map((id) => this.areaName(id, (config.areas.find((a) => a.area === id) || {}).name));
      lines.push(`Not on the map yet: ${names.join(", ")}. Place them in Map Fusion, or give them a box in the card.`);
    }
    return lines.map((l) => `<div class="notice">${escapeHtml(l)}</div>`).join("");
  }

  private template(config: CardConfig, resolved: ResolvedMap): string {
    const header = config.title ? `<div class="header">${escapeHtml(config.title)}</div>` : "";
    const bounds = this.bounds(resolved);
    if (!bounds) {
      const notices = this.fusedError ? "" : this.notices(config, resolved);
      return `<style>${STYLES}</style><ha-card>${header}<div class="empty">${escapeHtml(this.emptyText(config))}</div>${notices}</ha-card>`;
    }

    const spanX = bounds.maxX - bounds.minX;
    const spanY = bounds.maxY - bounds.minY;
    const span = Math.max(spanX, spanY);
    const pad = Math.max(0.1, span * 0.02);
    const font = Math.min(0.6, Math.max(0.12, span * 0.03));
    const dotR = Math.min(0.25, Math.max(0.08, span * 0.012));

    const layers = this.areaLayers(config, resolved, font, dotR);
    const rooms = resolved.rooms
      .map((rings) => `<path class="room-unlinked" d="${ringsPath(rings)}"/>`)
      .join("");
    const box: ViewBox = { x: bounds.minX - pad, y: bounds.minY - pad, width: spanX + pad * 2, height: spanY + pad * 2 };
    const view = this.view(config);
    const drawing = view === "3d" ? this.scene(config, resolved, layers, rooms, box) : this.planView(layers, rooms, box);
    return (
      `<style>${STYLES}</style><ha-card>${header}<div class="map">${this.viewToggle(config, view)}${drawing}</div>` +
      `${this.notices(config, resolved)}${this.legend(config)}</ha-card>`
    );
  }

  /** Each area's shape, label, sensors and target dots; fills `this.labels`. */
  private areaLayers(config: CardConfig, resolved: ResolvedMap, font: number, dotR: number): AreaLayer[] {
    const f = (n: number) => n.toFixed(3);
    this.labels = [];
    let sensorIndex = 0;
    return resolved.areas.map((area, ai) => {
      const name = this.areaName(area.area, area.name);
      const shape = area.polygons
        ? `<path d="${ringsPath(area.polygons)}"/>`
        : `<rect x="${f(area.x)}" y="${f(area.y)}" width="${f(area.width)}" height="${f(area.height)}"/>`;
      const label = labelAt(area, name, font);
      const layer: AreaLayer = {
        offset: area.floor_offset,
        defs: `<clipPath id="clip-${ai}">${shape}</clipPath>`,
        area:
          `<g class="area" data-area="${escapeHtml(area.area)}" data-shape="${area.shape}"><title>${escapeHtml(name)}</title>` +
          shape.replace(/^<(path|rect) /, '<$1 class="area-box" ') +
          `<text class="area-label" data-label="${ai}" x="${f(label.x)}" y="${f(label.y)}" font-size="${f(font)}">${escapeHtml(name)}</text>` +
          `<g class="trackers" data-trackers="${ai}"></g></g>`,
        overlays: [],
        dots: [],
      };
      this.labels.push({
        x: label.x,
        y: label.y,
        font,
        ring: dotR * 0.75,
        right: area.x + area.width - font * 0.3,
        name,
      });

      area.sensors.forEach((sensor, si) => {
        const driver = getDriver(sensor.type);
        const color = escapeHtml(sensor.color || PALETTE[sensorIndex++ % PALETTE.length]);
        if (!driver) return;
        if (config.show_fov && driver.fov) {
          layer.overlays.push(
            `<path class="fov" clip-path="url(#clip-${ai})" fill="${color}" d="${fovPath(area, sensor, driver.fov.halfAngle, driver.fov.range)}"/>`,
          );
        }
        const o = sensorOrigin(area, sensor);
        layer.overlays.push(
          `<circle class="sensor" cx="${f(o.x)}" cy="${f(o.y)}" r="${f(dotR * 0.7)}" fill="${color}"><title>${escapeHtml(sensor.name || driver.label)}</title></circle>`,
        );
        driver.targets(this.hassObj, sensor).forEach((_t, ti) => {
          layer.dots.push(
            `<circle class="target hidden" data-target="${ai}-${si}-${ti}" cx="0" cy="0" r="${f(dotR)}" fill="${color}"/>`,
          );
        });
      });
      return layer;
    });
  }

  /** SVG content for some areas: shapes first, then sensors, then targets on top. */
  private layerSvg(layers: AreaLayer[], rooms: string): string {
    const pick = (get: (l: AreaLayer) => string) => layers.map(get).join("");
    return (
      `<defs>${pick((l) => l.defs)}</defs>${rooms}${pick((l) => l.area)}` +
      `${pick((l) => l.overlays.join(""))}<g class="targets">${pick((l) => l.dots.join(""))}</g>`
    );
  }

  private planView(layers: AreaLayer[], rooms: string, box: ViewBox): string {
    const viewBox = [box.x, box.y, box.width, box.height].map((n) => n.toFixed(3)).join(" ");
    return (
      `<svg viewBox="${viewBox}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Presence map">` +
      `${this.layerSvg(layers, rooms)}</svg>`
    );
  }

  /** The 3D view: one SVG layer per floor height, walls and steps between them. */
  private scene(config: CardConfig, resolved: ResolvedMap, layers: AreaLayer[], rooms: string, box: ViewBox): string {
    const offsets = layers.map((l) => l.offset);
    if (rooms) {
      offsets.push(0); // unlinked rooms stay on level 0
    }
    const heights = offsets
      .filter((o, i) => offsets.indexOf(o) === i)
      .sort((a, b) => a - b);
    const levels: Level[] = heights.map((offset) => {
      const onLevel = layers.filter((l) => l.offset === offset);
      return { offset, svg: this.layerSvg(onLevel, offset === 0 ? rooms : "") };
    });
    const wallBase = Math.min(0, heights[0]!);
    const input: SceneInput = {
      box,
      levels,
      walls: this.walls(config, resolved),
      wallBase,
      wallTop: config.wall_height,
      steps: resolved.areas
        .filter((a) => a.floor_offset > wallBase)
        .map((a) => ({ offset: a.floor_offset, rings: outline(a) })),
    };
    const ratio = Math.round((box.height / box.width) * 100);
    const height = Math.max(SCENE_HEIGHT.min, Math.min(SCENE_HEIGHT.max, ratio));
    return (
      `<div class="scene" data-scene role="img" aria-label="Presence map, 3D. Drag to turn, pinch or Ctrl + scroll to zoom, double-click to reset." ` +
      `style="padding-bottom:${height}%">${sceneHtml(input)}</div>`
    );
  }

  private walls(config: CardConfig, resolved: ResolvedMap): Point[][] {
    const shapes = resolved.areas.map(outline).concat(resolved.rooms);
    const key = `${config.wall_thickness}|${shapes.map(ringsPath).join("|")}`;
    const cached = this.wallCache && this.wallCache.key === key;
    if (!cached) {
      this.wallCache = { key, rings: wallRings(shapes, config.wall_thickness) };
    }
    return this.wallCache!.rings;
  }

  private viewToggle(config: CardConfig, view: MapView): string {
    if (!config.view_toggle) {
      return "";
    }
    const toggle = VIEW_TOGGLE[view];
    return (
      `<button type="button" class="view-toggle" data-view-toggle="${toggle.next}" title="${toggle.title}" ` +
      `aria-label="${toggle.title}">${toggle.label}</button>`
    );
  }

  // -- 3D camera --------------------------------------------------------

  /** Events are listened for once, on the shadow root, so re-renders keep them. */
  private listen(): void {
    const root = this.root;
    root.addEventListener("click", (event) => {
      const button = closest(event.target, "[data-view-toggle]");
      if (!button) return;
      this.chosenView = button.getAttribute("data-view-toggle") === "3d" ? "3d" : "2d";
      this.render();
    });
    root.addEventListener("pointerdown", (event) => {
      const e = event as PointerEvent;
      const scene = closest(e.target, "[data-scene]");
      if (!scene) return;
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try {
        scene.setPointerCapture(e.pointerId);
      } catch {
        // The pointer went away already.
      }
    });
    root.addEventListener("pointermove", (event) => this.onPointerMove(event as PointerEvent));
    const release = (event: Event) => {
      this.pointers.delete((event as PointerEvent).pointerId);
    };
    root.addEventListener("pointerup", release);
    root.addEventListener("pointercancel", release);
    root.addEventListener(
      "wheel",
      (event) => {
        const e = event as WheelEvent;
        const zooming = e.ctrlKey && !!closest(e.target, "[data-scene]");
        if (!zooming) return;
        e.preventDefault();
        this.camera = zoomBy(this.camera, Math.exp(-e.deltaY * WHEEL_ZOOM_PER_PX));
        this.applyCamera();
      },
      { passive: false },
    );
    root.addEventListener("dblclick", (event) => {
      if (!closest(event.target, "[data-scene]")) return;
      this.camera = { ...CAMERA.start };
      this.applyCamera();
    });
  }

  private onPointerMove(e: PointerEvent): void {
    const last = this.pointers.get(e.pointerId);
    if (!last) return;
    const now = { x: e.clientX, y: e.clientY };
    if (this.pointers.size === 1) {
      this.camera = orbit(this.camera, now.x - last.x, now.y - last.y);
    } else {
      // Pinch: zoom by how much this finger moved away from the other one.
      const other = Array.from(this.pointers.entries()).find(([id]) => id !== e.pointerId);
      const before = other ? Math.hypot(last.x - other[1].x, last.y - other[1].y) : 0;
      const after = other ? Math.hypot(now.x - other[1].x, now.y - other[1].y) : 0;
      if (before > 0 && after > 0) {
        this.camera = zoomBy(this.camera, after / before);
      }
    }
    this.pointers.set(e.pointerId, now);
    this.applyCamera();
  }

  /** Point the 3D view's camera; does nothing in 2D. */
  private applyCamera(): void {
    const scene = this.root.querySelector<HTMLElement>("[data-scene]");
    const world = this.root.querySelector<HTMLElement>("[data-world]");
    if (!scene || !world) return;
    const size = { width: scene.clientWidth, height: scene.clientHeight };
    const fit = fitScale(
      { width: Number(world.getAttribute("data-width")), height: Number(world.getAttribute("data-height")) },
      size,
    );
    if (size.width > 0) {
      scene.style.perspective = `${Math.round(size.width * CAMERA.perspective)}px`;
    }
    world.style.transform = worldTransform(this.camera, fit);
  }

  /** Re-fit the 3D view when the card changes size. */
  private watchSize(): void {
    window.addEventListener("resize", this.onResize);
    const Observer = (window as { ResizeObserver?: new (cb: () => void) => { observe(el: Element): void; disconnect(): void } })
      .ResizeObserver;
    if (Observer && !this.resizeObserver) {
      const observer = new Observer(this.onResize);
      observer.observe(this);
      this.resizeObserver = observer;
    }
  }

  private trackerColor(config: CardConfig, k: number): string {
    const t = config.trackers[k];
    return (t && t.color) || TRACKER_PALETTE[k % TRACKER_PALETTE.length]!;
  }

  private legend(config: CardConfig): string {
    if (!config.show_legend || !config.trackers.length) return "";
    const items = config.trackers.map((t, k) => {
      const color = escapeHtml(this.trackerColor(config, k));
      return (
        `<div class="legend-item" data-tracker="${k}">` +
        `<svg class="swatch" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.5" stroke="${color}"/></svg>` +
        `<span class="legend-name">${escapeHtml(trackerName(this.hassObj, t))}</span>` +
        `<span class="legend-area" data-tracker-area="${k}"></span></div>`
      );
    });
    return `<div class="legend">${items.join("")}</div>`;
  }

  /** Width of an area's label in map units; estimated where SVG can't measure. */
  private labelWidth(ai: number, box: LabelBox): number {
    const el = this.root.querySelector<SVGTextElement>(`[data-label="${ai}"]`);
    try {
      const w = el && typeof el.getComputedTextLength === "function" ? el.getComputedTextLength() : 0;
      if (w > 0) return w;
    } catch {
      // Not laid out yet (hidden card); fall back to the estimate.
    }
    return box.name.length * box.font * 0.55;
  }

  /** Place a hollow ring beside each area's name for every tracker in it. */
  private updateTrackers(config: CardConfig, mapAreas: MapArea[]): void {
    const hass = this.hassObj;
    if (!hass || !config.trackers.length) return;
    const locations = config.trackers.map((t) => trackerLocation(hass, t));

    locations.forEach((loc, k) => {
      const el = this.root.querySelector(`[data-tracker-area="${k}"]`);
      if (el && el.textContent !== loc.label) el.textContent = loc.label;
    });

    const f = (n: number) => n.toFixed(3);
    mapAreas.forEach((area, ai) => {
      const group = this.root.querySelector(`[data-trackers="${ai}"]`);
      const box = this.labels[ai];
      if (!group || !box) return;
      const inside: number[] = [];
      locations.forEach((loc, k) => {
        if (loc.areaId === area.area) inside.push(k);
      });

      const step = box.ring * 3.2;
      let x = box.x + this.labelWidth(ai, box) + box.font * 0.4 + box.ring;
      let y = box.y - box.font * 0.35;
      const rings = inside.map((k) => {
        if (x + box.ring > box.right && x > box.x + box.ring * 2) {
          // Out of room on this line: wrap below the label.
          x = box.x + box.ring;
          y += box.font * 1.1;
        }
        const name = escapeHtml(trackerName(hass, config.trackers[k]!));
        const ring =
          `<circle class="tracker" data-tracker-ring="${k}" cx="${f(x)}" cy="${f(y)}" r="${f(box.ring)}" stroke="${escapeHtml(this.trackerColor(config, k))}"><title>${name}</title></circle>`;
        x += step;
        return ring;
      });
      const html = rings.join("");
      if (group.getAttribute("data-html") !== html) {
        group.setAttribute("data-html", html);
        group.innerHTML = html;
      }
    });
  }

  private updateTargets(config: CardConfig, mapAreas: MapArea[]): void {
    const hass = this.hassObj;
    if (!hass) return;
    mapAreas.forEach((area, ai) => {
      area.sensors.forEach((sensor, si) => {
        const driver = getDriver(sensor.type);
        if (!driver) return;
        driver.targets(hass, sensor).forEach((target, ti) => {
          const dot = this.root.querySelector<SVGCircleElement>(`[data-target="${ai}-${si}-${ti}"]`);
          if (!dot) return;
          const local = driver.read(hass, target);
          const p = local ? sensorToMap(area, sensor, local) : null;
          const visible = !!p && (!config.hide_outside_area || inside(area, p));
          if (p && visible) {
            // CSS transform (not the attribute) so moves animate. A dot that
            // was hidden jumps straight to its spot instead of sliding there.
            const appearing = dot.classList.contains("hidden");
            if (appearing) dot.style.transition = "none";
            dot.style.transform = `translate(${p.x.toFixed(3)}px, ${p.y.toFixed(3)}px)`;
            if (appearing) {
              void dot.getBoundingClientRect();
              dot.style.transition = "";
            }
          }
          dot.classList.toggle("hidden", !visible);
        });
      });
    });
  }
}

/** The nearest element at or above `target` matching `selector`. */
function closest(target: EventTarget | null, selector: string): Element | null {
  const el = target as Element | null;
  return el && typeof el.closest === "function" ? el.closest(selector) : null;
}

function inside(area: MapArea, p: Point): boolean {
  return area.polygons ? insidePolygons(area.polygons, p) : insideArea(area, p);
}

/**
 * Where an area's label starts (left end, baseline). Boxes: top-left
 * corner. Outlines: centred on Map Fusion's label point, which is inside
 * the room even for L shapes, using an estimated text width.
 */
function labelAt(area: MapArea, name: string, font: number): Point {
  if (!area.label) return { x: area.x + font * 0.5, y: area.y + font * 1.3 };
  const width = name.length * font * 0.55;
  const x = Math.max(area.x + font * 0.3, Math.min(area.label.x - width / 2, area.x + area.width - width - font * 0.3));
  return { x, y: area.label.y + font * 0.35 };
}
