// F3D ENG-006 / ENG-012 / ENG-017: the simulation-to-view contract and the
// pure camera math the 3D renderer uses. A RenderFrame is derived, immutable
// and fog-correct, and building frames can never change the simulation.
import { describe, expect, it } from 'vitest';
import { FUSIONS, Game, LEPTONS } from '../../packages/fusion/src/index';
import {
  ROCK_HEIGHT, WATER_HEIGHT, buildMapView, buildRenderFrame, cellAt, clampOrbit, eyeOf, facingYaw,
  mapRevision, rayPlane, revealedTo, screenAxes, PITCH_MAX, PITCH_MIN,
} from '../../packages/fusion-view/src/index';

const PACK = FUSIONS[0];

function match(seed = 11, ai = true) {
  const map = PACK.maps.find(m => (m.starts?.length ?? 2) >= 2) ?? PACK.maps[0];
  return new Game({
    pack: PACK, mapId: map.id, seed,
    players: [
      { name: 'A', faction: PACK.factions[0].id, ai },
      { name: 'B', faction: PACK.factions[1 % PACK.factions.length].id, ai },
    ],
  });
}

describe('RenderFrameV1 (ENG-006)', () => {
  it('building frames every tick leaves the checksum stream identical', () => {
    const watched = match(), control = match();
    for (let t = 0; t < 600; t++) {
      buildRenderFrame(watched, 0);
      buildRenderFrame(watched, 1, { observer: true });
      buildMapView(watched);
      watched.step(); control.step();
      expect(watched.checksum()).toBe(control.checksum());
    }
  });

  it('is frozen and holds no reference into Game state', () => {
    const g = match();
    for (let t = 0; t < 30; t++) g.step();
    const f = buildRenderFrame(g, 0);
    expect(Object.isFrozen(f)).toBe(true);
    expect(Object.isFrozen(f.entities)).toBe(true);
    const ev = f.entities[0];
    expect(Object.isFrozen(ev)).toBe(true);
    expect(() => { (ev as { x: number }).x = 99; }).toThrow();
    const live = g.entities.get(ev.id)!;
    expect(ev).not.toBe(live);
    expect(ev.x).toBe(live.x / LEPTONS);
    // The fog array is a copy: scribbling on it does not touch the player.
    const before = g.players[0].explored.slice();
    f.fog!.fill(0);
    expect(g.players[0].explored).toEqual(before);
    expect(f.visibilityMode).toBe('legacy-full-sim');
    expect(f.schemaVersion).toBe(1);
  });

  it('hides enemy units outside the viewer\'s sight and never shows dead or carried entities', () => {
    const g = match(5, false);
    for (let t = 0; t < 20; t++) g.step();
    const enemy = [...g.entities.values()].find(e => e.owner === 1 && e.kind === 'unit')!;
    expect(enemy).toBeTruthy();
    const cell = g.cellOf(enemy);
    g.players[0].visible[cell] = 0;
    expect(revealedTo(g, 0, enemy)).toBe(false);
    expect(buildRenderFrame(g, 0).entities.some(e => e.id === enemy.id)).toBe(false);
    g.players[0].visible[cell] = 1;
    expect(buildRenderFrame(g, 0).entities.find(e => e.id === enemy.id)?.relation).toBe('enemy');
    // Disguised enemies stay hidden even in sight; own units always show.
    enemy.disguised = true;
    expect(buildRenderFrame(g, 0).entities.some(e => e.id === enemy.id)).toBe(false);
    expect(buildRenderFrame(g, 1).entities.find(e => e.id === enemy.id)?.relation).toBe('own');
    enemy.disguised = false;
    enemy.hp = 0;
    expect(buildRenderFrame(g, 1).entities.some(e => e.id === enemy.id)).toBe(false);
    // An observer sees everything alive, without fog.
    const obs = buildRenderFrame(g, 0, { observer: true });
    expect(obs.fog).toBeNull();
    expect(obs.entities.length).toBe([...g.entities.values()].filter(e => e.hp > 0 && !e.carriedBy).length);
  });

  it('fog codes cells 0 unexplored, 1 explored, 2 visible', () => {
    const g = match();
    for (let t = 0; t < 10; t++) g.step();
    const f = buildRenderFrame(g, 0);
    const p = g.players[0];
    for (let i = 0; i < f.fog!.length; i++) expect(f.fog![i]).toBe(p.visible[i] ? 2 : p.explored[i] ? 1 : 0);
  });

  it('map view heights only encode real blockers: water below, impassable rock above, ground level', () => {
    const g = match();
    const mv = buildMapView(g);
    for (let i = 0; i < mv.w * mv.h; i++) {
      const t = g.pack.terrains[g.map.terrain[i]];
      if (t.water) expect(mv.heights[i]).toBe(Math.fround(WATER_HEIGHT));
      else if (!t.foot && !t.vehicle) expect(mv.heights[i]).toBe(Math.fround(ROCK_HEIGHT));
      else expect(mv.heights[i]).toBe(0);
    }
    const rev = mapRevision(g);
    expect(mapRevision(g)).toBe(rev);
    const i = g.map.terrain.findIndex((_, k) => g.pack.terrains[g.map.terrain[k]].vehicle);
    g.map.concrete[i] ^= 1;
    expect(mapRevision(g)).not.toBe(rev);
  });
});

describe('RTS camera math (ENG-012)', () => {
  it('clamps pitch, distance and target to the map', () => {
    const c = { tx: -5, tz: 999, dist: 1, yaw: -Math.PI / 2, pitch: 0 };
    clampOrbit(c, 64, 48);
    expect(c).toMatchObject({ tx: 0, tz: 48, pitch: PITCH_MIN });
    expect(c.yaw).toBeCloseTo(Math.PI * 1.5);
    c.pitch = 3; clampOrbit(c, 64, 48);
    expect(c.pitch).toBe(PITCH_MAX);
  });

  it('a ray from the eye through the target lands on the target cell from any heading', () => {
    for (const yaw of [0, Math.PI / 4, Math.PI / 2, 2.5, Math.PI, 5.5]) {
      const c = { tx: 20.5, tz: 30.25, dist: 25, yaw, pitch: 0.9 };
      const eye = eyeOf(c);
      const hit = rayPlane(eye, { x: c.tx - eye.x, y: -eye.y, z: c.tz - eye.z }, 0)!;
      expect(hit.x).toBeCloseTo(20.5);
      expect(hit.z).toBeCloseTo(30.25);
      expect(cellAt(hit.x, hit.z, 64, 64)).toEqual({ x: 20, y: 30 });
    }
    expect(cellAt(-0.1, 3, 64, 64)).toBeNull();
    expect(rayPlane({ x: 0, y: 5, z: 0 }, { x: 1, y: 0, z: 0 }, 0)).toBeNull();
  });

  it('screen axes are orthonormal and rotate with the heading', () => {
    const a = screenAxes(0);
    expect(a.right).toEqual([1, 0]);
    expect(a.down[0]).toBeCloseTo(0); expect(a.down[1]).toBeCloseTo(1);
    const b = screenAxes(Math.PI / 2);
    expect(b.right[0]).toBeCloseTo(0); expect(b.right[1]).toBeCloseTo(1);
    expect(b.right[0] * b.down[0] + b.right[1] * b.down[1]).toBeCloseTo(0);
  });

  it('facing 0 points a +Z-forward model north (-Z) and 64 east (+X)', () => {
    const dir = (f: number) => { const a = facingYaw(f); return [Math.sin(a), Math.cos(a)]; };
    const n = dir(0), e = dir(64), s = dir(128);
    expect(n[0]).toBeCloseTo(0); expect(n[1]).toBeCloseTo(-1);
    expect(e[0]).toBeCloseTo(1); expect(e[1]).toBeCloseTo(0);
    expect(s[1]).toBeCloseTo(1);
  });
});
