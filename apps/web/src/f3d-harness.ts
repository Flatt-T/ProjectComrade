// Development fixture for the Fusion 3D renderer (F3D ENG-007 comparison
// fixture / ENG-041 measurement). Not part of the production bundle: it runs a
// local all-AI match through the same renderer the battle screens use and
// records frame-time percentiles and renderer counters.
//   /f3d.html?pack=<fusion id>&seed=7&players=4&speed=300&viewer=-1
import { ECONOMY_V1, FUSIONS, Game, LocalSession, PACKS, WORLDGEN_DEFAULT, seamBridgeDefs, worldgenSpecFor } from '../../../packages/fusion/src/index';
import { FusionRenderer3D } from '../../../packages/fusion-renderer-3d/src/renderer';
import { structureArchetype, unitArchetype } from '../../../packages/fusion-renderer-3d/src/models';
import { FusionRenderer } from '../../../packages/fusion/src/render';
import { maxZoomOf } from './view3d';

const q = new URLSearchParams(location.search);
const pack = FUSIONS.find(f => f.id === q.get('pack')) ?? FUSIONS[0];
const seed = Number(q.get('seed') ?? 7);
const count = Math.max(2, Math.min(pack.maps[0].starts?.length ?? 4, Number(q.get('players') ?? 4)));
const viewer = Number(q.get('viewer') ?? -1);
const speed = Number(q.get('speed') ?? 300);
const mapId = q.get('map') ?? pack.maps.find(m => (m.starts?.length ?? 2) >= count)?.id ?? pack.maps[0].id;

// ?seamless=1: a frontier region at a world offset (THU-2943), to see the land beyond its edges.
// &tx=&ty= pick the world tile; &seambridges=1 lays the seam bridge halves; &at=x,y centres the camera.
const seamless = q.get('seamless') === '1';
const tileX = Number(q.get('tx') ?? 1), tileY = Number(q.get('ty') ?? 0);
const td = PACKS.td;
const game = seamless
  ? new Game({
    pack: td, mapId: 'worldgen', seed,
    worldgen: {
      ...worldgenSpecFor(td, WORLDGEN_DEFAULT, seed, { seed: 4242, ox: tileX * WORLDGEN_DEFAULT.width, oy: tileY * WORLDGEN_DEFAULT.height }),
      ...(q.get('seambridges') === '1' ? { seamBridges: 2 } : {}),
    },
    players: [0, 1].map(i => ({ name: `AI ${i + 1}`, faction: td.factions[i % td.factions.length].id, ai: true })),
  })
  : new Game({
    pack, mapId, seed,
    players: Array.from({ length: count }, (_, i) => ({
      name: `AI ${i + 1}`, faction: pack.factions[i % pack.factions.length].id, ai: true,
    })),
  });
const canvas = document.querySelector<HTMLCanvasElement>('canvas.overlay')!;
const stage = document.getElementById('stage')!;
const hud = document.getElementById('hud')!;
// ?r=2d draws with the Canvas2D renderer instead (same surface).
const renderer = q.get('r') === '2d'
  ? Object.assign(new FusionRenderer(canvas, game, Math.max(0, viewer)), { stats: () => ({ calls: 0, triangles: 0, geometries: 0, textures: 0 }), lastFrame: null as { entities: unknown[] } | null })
  : new FusionRenderer3D(canvas, game, Math.max(0, viewer), { observer: viewer < 0 });
const session = new LocalSession(game, 0, speed);
const start = game.mapPreset.starts[Math.max(0, viewer)] ?? game.mapPreset.starts[0];
const at = /^(-?\d+),(-?\d+)$/.exec(q.get('at') ?? '');
if (seamless) Object.assign(renderer, { overscan: 10 });
renderer.centerOn(at ? Number(at[1]) : start.x, at ? Number(at[2]) : start.y);
// Seam bridges: the neighbours' halves, from the shared field, drawn past the edges
// (the live world screen gets these, with their state, from the border view).
const spec0 = game.worldgenSpec;
if (seamless && spec0?.world && spec0.seamBridges) {
  const { w, h } = game.map;
  const cells: { x: number; y: number; up: boolean }[] = [];
  for (const [dx, dy, edge] of [[1, 0, 'west'], [-1, 0, 'east'], [0, 1, 'north'], [0, -1, 'south']] as const) {
    const n = { ...spec0, world: { ...spec0.world, ox: spec0.world.ox + dx * w, oy: spec0.world.oy + dy * h } };
    for (const d of seamBridgeDefs(game.pack, n).filter(b => b.seam === edge)) {
      const len = d.y1 === d.y2 ? d.x2 - d.x1 : d.y2 - d.y1;
      for (let k = 1; k < len; k++) for (let c = 0; c < (d.width ?? 2); c++) {
        const [lx, ly] = d.y1 === d.y2 ? [d.x1 + k, d.y1 + c] : [d.x1 + c, d.y1 + k];
        if (lx < 0 || ly < 0 || lx >= w || ly >= h) continue;
        cells.push({ x: lx + dx * w, y: ly + dy * h, up: true });
      }
    }
  }
  Object.assign(renderer, { beyondDecks: cells });
}
// Inspection handle for fixture tooling (dev-only page).
(window as unknown as { __f3d?: unknown }).__f3d = { game, renderer };

// ?gallery=1: one of every unit and structure archetype in the pack, laid out
// around the first start for model review (some damaged, to show smoke and fire).
if (q.get('gallery') === '1' && renderer instanceof FusionRenderer3D) {
  const { w, h } = game.map;
  const free = (cx: number, cy: number, fw = 1, fh = 1, water = false) => {
    for (let r = 0; r < 30; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 1 || y < 1 || x + fw >= w - 1 || y + fh >= h - 1) continue;
      let ok = true;
      for (let j = 0; j < fh && ok; j++) for (let i = 0; i < fw && ok; i++) {
        const k = (y + j) * w + x + i, t = game.pack.terrains[game.map.terrain[k]];
        ok = !game.map.occupied[k] && !game.unitInCell(k) && (water ? !!t.water : !t.water && t.vehicle);
      }
      if (ok) return { x, y };
    }
    return null;
  };
  const seenU = new Set<string>(), seenS = new Set<string>();
  let n = 0;
  for (const u of Object.values(game.pack.units)) {
    const a = unitArchetype(game, u.id);
    if (seenU.has(a)) continue;
    seenU.add(a);
    const spot = free(start.x - 8 + (n % 6) * 3, start.y + 6 + Math.floor(n / 6) * 3, 1, 1, u.kind === 'naval');
    if (!spot) continue;
    const e = game.spawnUnit(u.id, n % 2, spot.y * w + spot.x);
    if (e && n % 5 === 3) e.hp = Math.floor(e.maxHp * 0.2);
    n++;
  }
  n = 0;
  for (const s of Object.values(game.pack.structures)) {
    const a = structureArchetype(game, s.id);
    if (seenS.has(a)) continue;
    seenS.add(a);
    const spot = free(start.x - 14 + (n % 5) * 5, start.y - 14 + Math.floor(n / 5) * 5, s.w, s.h, !!s.onWater);
    if (!spot) continue;
    const e = game.spawnStructure(s.id, n % 2, spot.x, spot.y);
    if (e && n % 4 === 2) e.hp = Math.floor(e.maxHp * 0.3);
    n++;
  }
}

// ?territory=1: the THU-2944 territory economy on, with a walled claim for
// player 1 near the start and one for player 2, to review the border outlines.
if (q.get('territory') === '1') {
  (game as unknown as { mmo: unknown }).mmo = { structureHpMultiplier: 1, supplyCap: 0, upkeepPerPointPerMinute: 0, maxCompounds: 0, economy: ECONOMY_V1 };
  const wall = Object.values(game.pack.structures).find(s => s.wall && s.w === 1 && s.h === 1);
  const ok = (x: number, y: number) => {
    if (x < 1 || y < 1 || x >= game.map.w - 1 || y >= game.map.h - 1) return false;
    const i = y * game.map.w + x, t = game.pack.terrains[game.map.terrain[i]];
    return !game.map.occupied[i] && !t.water && t.vehicle;
  };
  const ringFor = (slot: number, cx: number, cy: number, r: number) => {
    if (!wall) return;
    for (let d = -r; d <= r; d++) for (const [x, y] of [[cx + d, cy - r], [cx + d, cy + r], [cx - r, cy + d], [cx + r, cy + d]]) {
      if (ok(x, y)) game.spawnStructure(wall.id, slot, x, y);
    }
  };
  ringFor(0, start.x + 3, start.y + 3, 7);
  const other = game.mapPreset.starts[1];
  if (other) ringFor(1, other.x, other.y, 6);
  game.recomputeTerritory();
}

const resize = () => { canvas.width = stage.clientWidth; canvas.height = stage.clientHeight; renderer.clampCamera(); };
resize();
new ResizeObserver(resize).observe(stage);

let drag: { x: number; y: number } | null = null;
canvas.addEventListener('pointerdown', e => { drag = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); });
canvas.addEventListener('pointerup', () => { drag = null; });
canvas.addEventListener('pointermove', e => {
  if (!drag) { renderer.hover = renderer.pick(e.offsetX, e.offsetY)?.id ?? 0; return; }
  renderer.camera.x -= (e.clientX - drag.x) / renderer.camera.zoom;
  renderer.camera.y -= (e.clientY - drag.y) / renderer.camera.zoom;
  renderer.clampCamera();
  drag = { x: e.clientX, y: e.clientY };
});
canvas.addEventListener('wheel', e => { e.preventDefault(); renderer.camera.zoom = Math.max(0.2, Math.min(maxZoomOf(renderer), renderer.camera.zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12))); renderer.clampCamera(); }, { passive: false });
canvas.addEventListener('click', e => { const hit = renderer.pick(e.offsetX, e.offsetY); renderer.selected = new Set(hit ? [hit.id] : []); });

const frames: number[] = [];
let last = performance.now();
const pct = (p: number) => { const s = [...frames].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0; };
function loop(now: number) {
  const dt = now - last; last = now;
  const alpha = session.update(Math.min(dt, 250));
  const t0 = performance.now();
  renderer.draw(alpha);
  frames.push(performance.now() - t0);
  if (frames.length > 600) frames.shift();
  if ((game.tick & 7) === 0) {
    const st = renderer.stats();
    const units = renderer.lastFrame?.entities.length ?? 0;
    hud.textContent = `Fusion 3D fixture · ${pack.name} · ${mapId} · seed ${seed}\n`
      + `tick ${game.tick} · entities shown ${units} · checksum ${game.checksum()}\n`
      + `draw CPU ms p50 ${pct(0.5).toFixed(2)} p95 ${pct(0.95).toFixed(2)} p99 ${pct(0.99).toFixed(2)}\n`
      + `GPU calls ${st.calls} · tris ${st.triangles} · geos ${st.geometries} · tex ${st.textures}\n`
      + `drag pan · wheel zoom · [ ] rotate · PgUp/PgDn tilt · backslash north`;
  }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
(window as unknown as { f3d: unknown }).f3d = { game, renderer, frames, pct };
