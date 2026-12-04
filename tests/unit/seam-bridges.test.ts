// THU-2943 seam bridges: a bridge whose water straddles a region seam is laid
// as two halves, one per region, found from the shared world field alone, so
// the halves meet exactly at the seam. Each half has one authority.
import { describe, expect, it } from 'vitest';
import {
  CLASSIC_PACKS, Game, WORLDGEN_DEFAULT, captureGame, generateWorldMap, layoutBridges, restoreGame,
  seamBridgeDefs, worldgenSpecFor, type GameSetup, type MapData, type WorldgenSpec,
} from '../../packages/fusion/src/index';

const PACK = CLASSIC_PACKS[0];
const W = WORLDGEN_DEFAULT.width, H = WORLDGEN_DEFAULT.height;
const WORLD_SEED = 424242;
const tileSpec = (tx: number, ty: number, seamBridges = 2): WorldgenSpec => ({
  ...worldgenSpecFor(PACK, WORLDGEN_DEFAULT, 1000 + tx * 7 + ty, { seed: WORLD_SEED, ox: tx * W, oy: ty * H }),
  seamBridges,
});

/** Lanes (and seam-edge deck cells) of a region's halves on one edge. */
function halves(spec: WorldgenSpec, edge: 'north' | 'south' | 'east' | 'west') {
  return seamBridgeDefs(PACK, spec).filter(d => d.seam === edge).map(d => (edge === 'east' || edge === 'west' ? d.y1 : d.x1));
}

describe('THU-2943 seam bridges', () => {
  it('the two regions of a seam find the same crossings, as matching halves', () => {
    let seamsWithBridges = 0;
    for (let tx = -3; tx <= 3; tx++) for (let ty = -3; ty <= 3; ty++) {
      const a = tileSpec(tx, ty), east = tileSpec(tx + 1, ty), south = tileSpec(tx, ty + 1);
      expect(halves(a, 'east')).toEqual(halves(east, 'west'));
      expect(halves(a, 'south')).toEqual(halves(south, 'north'));
      if (halves(a, 'east').length) seamsWithBridges++;
      if (halves(a, 'south').length) seamsWithBridges++;
    }
    // The shared field must actually produce seam crossings somewhere.
    expect(seamsWithBridges).toBeGreaterThan(3);
  });

  it('generated regions carry the halves out to their seam edges and meet deck to deck', () => {
    let met = 0;
    for (let tx = -3; tx <= 3 && met < 3; tx++) for (let ty = -3; ty <= 3 && met < 3; ty++) {
      const sa = tileSpec(tx, ty), sb = tileSpec(tx + 1, ty);
      const lanes = halves(sa, 'east');
      if (!lanes.length) continue;
      const A = generateWorldMap(PACK, sa, 1000 + tx * 7 + ty), B = generateWorldMap(PACK, sb, 1000 + (tx + 1) * 7 + ty);
      if (!A.report.seamless || !B.report.seamless) continue;
      for (const y of lanes) for (const lane of [y, y + 1]) {
        expect(A.map.deck![lane * W + (W - 1)]).toBeGreaterThan(0);
        expect(B.map.deck![lane * W]).toBeGreaterThan(0);
      }
      // Each half is a bridge of its own region, with its bank end inside.
      const seamBridges = A.map.bridges!.filter(b => b.spans.some(s => s.cells.some(c => c % W === W - 1)));
      expect(seamBridges.length).toBe(lanes.length);
      for (const b of seamBridges) {
        expect(b.ends.length).toBe(2); // one bank, two lanes
        expect(b.huts.length).toBe(1);
        for (const e of b.ends) expect(e % W).toBeLessThan(W - 1);
      }
      met++;
    }
    expect(met).toBeGreaterThan(0);
  });

  it('a region with seam halves regenerates, restores and repairs like any bridge map', () => {
    let tested = false;
    for (let tx = -3; tx <= 3 && !tested; tx++) for (let ty = -3; ty <= 3 && !tested; ty++) {
      const spec = tileSpec(tx, ty);
      if (!seamBridgeDefs(PACK, spec).length) continue;
      const seed = 1000 + tx * 7 + ty;
      const a = generateWorldMap(PACK, spec, seed), b = generateWorldMap(PACK, spec, seed);
      if (!a.report.seamless) continue;
      expect(Buffer.from(a.map.terrain)).toEqual(Buffer.from(b.map.terrain));
      expect(Buffer.from(a.map.deck!)).toEqual(Buffer.from(b.map.deck!));
      const setup: GameSetup = {
        pack: PACK, mapId: 'worldgen', seed, persistent: true, worldgen: spec,
        players: [{ name: 'A', faction: PACK.factions[0].id, ai: false }],
      };
      const g = new Game(setup);
      const seamIdx = g.map.bridges!.findIndex(br => br.spans.some(s => s.cells.some(c => c % W === 0 || c % W === W - 1 || c < W || c >= W * (H - 1))));
      expect(seamIdx).toBeGreaterThanOrEqual(0);
      g.damageSpan(g.bridges[seamIdx], 0, 100000, -1);
      const copy = restoreGame(captureGame(g, { seed }), [PACK]);
      expect(copy.bridges).toEqual(g.bridges);
      expect([...copy.map.spanUp!]).toEqual([...g.map.spanUp!]);
      expect(copy.checksum()).toBe(g.checksum());
      tested = true;
    }
    expect(tested).toBe(true);
  });

  it('specs without seamBridges lay no halves, and a non-seam edge bridge is still refused', () => {
    expect(seamBridgeDefs(PACK, tileSpec(0, 0, 0))).toEqual([]);
    const plain: WorldgenSpec = { ...tileSpec(0, 0) };
    delete plain.seamBridges;
    expect(seamBridgeDefs(PACK, plain)).toEqual([]);
    const map = generateWorldMap(PACK, plain, 1000).map as MapData;
    expect(() => layoutBridges(PACK, map, [{ x1: W - 6, y1: 40, x2: W, y2: 40 }], 'test')).toThrow(/region edge/);
    expect(() => layoutBridges(PACK, map, [{ x1: W - 6, y1: 40, x2: W, y2: 40, seam: 'west' }], 'test')).toThrow(/region edge/);
    expect(() => layoutBridges(PACK, map, [{ x1: W - 6, y1: 40, x2: W, y2: 40, seam: 'east' }], 'test')).not.toThrow();
  });
});
