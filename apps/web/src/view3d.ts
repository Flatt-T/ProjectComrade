// One battlefield view for the UI, backed by either the Canvas2D renderer or
// the 3D renderer (F3D UX-001). The battle screens keep calling the same
// FusionRenderer surface; switching carries the selection, hover, ghost, order
// markers, camera centre and zoom across so a player can flip mid-match.
import type { Game } from '../../../packages/fusion/src/game';
import { FusionRenderer } from '../../../packages/fusion/src/render';
import type { FusionRenderer3D } from '../../../packages/fusion-renderer-3d/src/renderer';

// Three.js loads only when a player first opens the 3D view, so the 2D path
// keeps its original download size.
const load3d = () => import('../../../packages/fusion-renderer-3d/src/renderer');

export type ViewMode = '2d' | '3d';
const KEY = 'comrade.view';

export function preferredView(): ViewMode {
  try {
    const q = new URLSearchParams(location.search).get('view');
    if (q === '3d' || q === '2d') return q;
    // A player's own choice wins; otherwise 3D wherever the GPU can carry it.
    const saved = localStorage.getItem(KEY);
    if (saved === '2d' || saved === '3d') return saved;
  } catch { /* private mode */ }
  return hardwareWebgl() ? '3d' : '2d';
}

let hardware: boolean | undefined;
/**
 * True when WebGL2 runs on a real GPU. Software rasterisers (SwiftShader,
 * llvmpipe) can draw the 3D view but too slowly to play on, so those start in
 * 2D; the player can still switch.
 */
export function hardwareWebgl(): boolean {
  if (hardware !== undefined) return hardware;
  hardware = false;
  try {
    const gl = document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true });
    if (gl) {
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      const name = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
      hardware = !/swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch { hardware = false; }
  return hardware;
}

export function savePreferredView(mode: ViewMode) {
  try { localStorage.setItem(KEY, mode); } catch { /* private mode */ }
}

/** True when the browser can start WebGL2 at all (checked once, cheaply). */
export function webglAvailable(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!c.getContext('webgl2');
  } catch { return false; }
}

export interface ViewControl {
  readonly mode: ViewMode;
  /** Resolves to the mode actually in effect (stays 2D if WebGL cannot start). */
  setMode(mode: ViewMode): Promise<ViewMode>;
  dispose(): void;
}

/**
 * Returns a FusionRenderer-shaped proxy plus its control. Code holding the
 * proxy never needs to know which renderer is active.
 */
export function createBattleView(
  canvas: HTMLCanvasElement, game: Game, viewer: number, initial: ViewMode = preferredView(),
): { view: FusionRenderer; control: ViewControl; ready: Promise<ViewMode> } {
  const flat = new FusionRenderer(canvas, game, viewer);
  let deep: FusionRenderer3D | null = null;
  let mode: ViewMode = '2d';
  let current: FusionRenderer | FusionRenderer3D = flat;

  const centreCell = (r: FusionRenderer | FusionRenderer3D) => r.screenToCell(canvas.width / 2, canvas.height / 2);
  const carry = (from: FusionRenderer | FusionRenderer3D, to: FusionRenderer | FusionRenderer3D) => {
    const c = centreCell(from);
    to.selected = new Set(from.selected);
    to.hover = from.hover;
    to.ghost = from.ghost;
    to.markers = [...from.markers];
    to.dragBox = null;
    to.camera.zoom = Math.min(from.camera.zoom, maxZoomOf(to));
    to.clampCamera();
    to.centerOn(c.x, c.y);
  };

  let disposed = false;
  const control: ViewControl = {
    get mode() { return mode; },
    async setMode(next: ViewMode) {
      if (next === mode || disposed) return mode;
      if (next === '3d') {
        if (!deep) {
          let made: FusionRenderer3D;
          try {
            const { FusionRenderer3D: R3D } = await load3d();
            if (disposed) return mode;
            made = new R3D(canvas, game, viewer);
          } catch { return mode; }
          if (!made.ok) { made.dispose(); return mode; }
          deep = made;
        }
        carry(flat, deep);
        current = deep;
        canvas.classList.add('view-3d');
      } else {
        if (deep) carry(deep, flat);
        current = flat;
        canvas.classList.remove('view-3d');
        // The 3D canvas stays alive for a quick flip back, but stops drawing.
      }
      mode = next;
      return mode;
    },
    dispose() {
      disposed = true;
      deep?.dispose();
      deep = null;
    },
  };

  const view = new Proxy(flat, {
    get(_t, prop) {
      const v = (current as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(current) : v;
    },
    set(_t, prop, value) {
      (current as unknown as Record<PropertyKey, unknown>)[prop] = value;
      return true;
    },
  });
  return { view, control, ready: initial === '3d' ? control.setMode('3d') : Promise.resolve(mode) };
}

/** Closest zoom a renderer allows: the 3D view goes down to a single unit; the 2D view stops at 3.5x. */
export function maxZoomOf(r: object): number {
  const z = (r as { maxZoom?: number }).maxZoom;
  return typeof z === 'number' && z > 0 ? z : 3.5;
}
