// Pure RTS camera math shared by renderers and tests (F3D ENG-012 / UX-001).
// The camera orbits a ground target with bounded pitch; yaw is free in 45°
// steps or continuous. Kept free of any GPU library so it is unit-testable.

export interface OrbitCamera {
  /** Ground target in cells. */
  tx: number;
  tz: number;
  /** Distance from target in cells. */
  dist: number;
  /** Radians: 0 looks north (towards -z). */
  yaw: number;
  /** Radians above the horizon. */
  pitch: number;
}

export const PITCH_MIN = (16 * Math.PI) / 180;
/** Near top-down, for reading a whole base from above. */
export const PITCH_MAX = (82 * Math.PI) / 180;
/** Close enough that a single soldier fills a good part of the view. */
export const DIST_MIN = 2.2;
export const DIST_MAX = 120;

export function clampOrbit(c: OrbitCamera, w: number, h: number, overscan = 0): void {
  c.pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, c.pitch));
  c.dist = Math.max(DIST_MIN, Math.min(DIST_MAX, c.dist));
  c.tx = Math.max(0 - overscan, Math.min(w + overscan, c.tx)); // 0 - x keeps +0 when x is 0
  c.tz = Math.max(0 - overscan, Math.min(h + overscan, c.tz));
  c.yaw = ((c.yaw % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
}

/** Eye position for an orbit camera, in renderer coordinates (X east, Y up, Z south). */
export function eyeOf(c: OrbitCamera, groundY = 0): { x: number; y: number; z: number } {
  const horiz = Math.cos(c.pitch) * c.dist;
  return {
    x: c.tx - Math.sin(c.yaw) * horiz,
    y: groundY + Math.sin(c.pitch) * c.dist,
    z: c.tz + Math.cos(c.yaw) * horiz,
  };
}

/** Screen-right and screen-down directions projected onto the ground plane. */
export function screenAxes(yaw: number): { right: [number, number]; down: [number, number] } {
  return {
    right: [Math.cos(yaw), Math.sin(yaw)],
    down: [-Math.sin(yaw), Math.cos(yaw)],
  };
}

/** Intersect a ray with the horizontal plane y = planeY. Null when parallel or behind. */
export function rayPlane(
  origin: { x: number; y: number; z: number }, dir: { x: number; y: number; z: number }, planeY: number,
): { x: number; z: number } | null {
  if (Math.abs(dir.y) < 1e-9) return null;
  const t = (planeY - origin.y) / dir.y;
  if (t < 0) return null;
  return { x: origin.x + dir.x * t, z: origin.z + dir.z * t };
}

/** Fractional cell point to integer cell, or null outside the map. */
export function cellAt(x: number, z: number, w: number, h: number): { x: number; y: number } | null {
  const cx = Math.floor(x), cy = Math.floor(z);
  return cx < 0 || cy < 0 || cx >= w || cy >= h ? null : { x: cx, y: cy };
}

/** Sim facing (0..255 clockwise from north) to a Y rotation for a +Z-forward model. */
export function facingYaw(facing: number): number {
  return Math.PI - (facing / 256) * Math.PI * 2;
}
