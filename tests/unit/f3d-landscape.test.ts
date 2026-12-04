// F3D presentation: the landscape (relief, colour, scenery) and the original
// per-archetype models. Presentation only: none of this feeds the simulation.
import { describe, expect, it } from 'vitest';
import { FUSIONS, Game, PACKS } from '../../packages/fusion/src/index';
import { buildMapView, WATER_SURFACE } from '../../packages/fusion-view/src/index';
import { buildLandscape, classify, SUB } from '../../packages/fusion-renderer-3d/src/terrain';
import {
  STRUCTURE_ARCHETYPES, UNIT_ARCHETYPES, sceneryParts, structureArchetype, structureParts, unitArchetype, unitParts,
} from '../../packages/fusion-renderer-3d/src/models';

const packs = [PACKS.td, ...FUSIONS];
const gameFor = (pack: (typeof packs)[number], mapId = pack.maps[0].id) => new Game({
  pack, mapId, seed: 7,
  players: [0, 1].map(i => ({ name: `AI ${i}`, faction: pack.factions[i % pack.factions.length].id, ai: true })),
});

describe('F3D landscape', () => {
  for (const pack of packs) {
    it(`${pack.id}: water sits below the surface, open land above it, deterministically`, () => {
      const game = gameFor(pack);
      const mv = buildMapView(game);
      const a = buildLandscape(game, mv, 3), b = buildLandscape(game, mv, 3);
      expect(Array.from(a.heights)).toEqual(Array.from(b.heights));
      expect(a.vw).toBe((mv.w + 2 * a.margin) * SUB + 1);
      const cls = classify(game);
      const at = (cx: number, cy: number) => a.heights[((cy + a.margin) * SUB + 1) * a.vw + (cx + a.margin) * SUB + 1];
      let checked = 0;
      for (let y = 2; y < mv.h - 2; y++) for (let x = 2; x < mv.w - 2; x++) {
        // Only cells whose whole neighbourhood shares a class: shorelines blend.
        const c = cls[y * mv.w + x];
        let uniform = true;
        for (let dy = -2; dy <= 2 && uniform; dy++) for (let dx = -2; dx <= 2; dx++) if (cls[(y + dy) * mv.w + x + dx] !== c) { uniform = false; break; }
        if (!uniform || game.map.deck?.[y * mv.w + x]) continue;
        if (c === 'water') expect(at(x, y)).toBeLessThan(WATER_SURFACE);
        if (c === 'land' || c === 'forest') expect(at(x, y)).toBeGreaterThan(WATER_SURFACE);
        checked++;
      }
      expect(checked).toBeGreaterThan(50);
      for (const v of a.heights) expect(Number.isFinite(v)).toBe(true);
      for (const v of a.colors) expect(v).toBeGreaterThanOrEqual(0);
    });
  }

  it('places scenery only where it belongs, and a bounded map carries on past its edges', () => {
    const game = gameFor(PACKS.td);
    const mv = buildMapView(game);
    const { w, h } = mv;
    const L = buildLandscape(game, mv, 1, {
      margin: 12, edgeDim: 0.35,
      terrainAt: (x, y) => game.map.terrain[Math.max(0, Math.min(h - 1, y)) * w + Math.max(0, Math.min(w - 1, x))],
    });
    expect(L.margin).toBe(12);
    const cls = classify(game);
    for (const s of L.scenery) {
      const cx = Math.floor(s.x), cy = Math.floor(s.z);
      if (cx < 0 || cy < 0 || cx >= w || cy >= h) continue;
      const c = cls[cy * w + cx];
      if (s.kind === 'conifer' || s.kind === 'broadleaf') expect(c).toBe('forest');
      if (s.kind === 'boulder') expect(c).toBe('rough');
    }
    expect(L.scenery.some(s => s.x < 0 || s.z < 0 || s.x > w || s.z > h)).toBe(true);
  });
});

describe('F3D models', () => {
  it('builds every archetype as non-empty geometry', () => {
    for (const a of UNIT_ARCHETYPES) {
      const m = unitParts(a);
      expect(m.team ?? m.fixed, a).toBeTruthy();
      expect(m.top, a).toBeGreaterThan(0);
    }
    for (const a of STRUCTURE_ARCHETYPES) {
      const m = structureParts(a);
      expect(m.team ?? m.fixed, a).toBeTruthy();
      expect(m.top, a).toBeGreaterThan(0);
    }
    for (const k of ['conifer', 'broadleaf', 'boulder', 'shrub'] as const) expect(sceneryParts(k).crown, k).toBeTruthy();
  });

  for (const pack of packs) {
    it(`${pack.id}: every unit and structure maps to a known archetype`, () => {
      const game = gameFor(pack);
      for (const u of Object.values(pack.units)) expect(UNIT_ARCHETYPES, u.id).toContain(unitArchetype(game, u.id));
      for (const s of Object.values(pack.structures)) expect(STRUCTURE_ARCHETYPES, s.id).toContain(structureArchetype(game, s.id));
    });
  }
});
