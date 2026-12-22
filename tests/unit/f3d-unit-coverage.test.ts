// PW37: every runtime unit has a fitting, detailed, animated 3D model.
import { describe, expect, it } from 'vitest';
import { coverage, KIND_ARCHETYPES } from '../../scripts/art/unit-coverage';
import { unitParts } from '../../packages/fusion-renderer-3d/src/models';
import { worldPack } from '../../packages/fusion/src/worldpack';

const rows = coverage();

describe('3D unit model coverage (PW37)', () => {
  it('accounts for every unit in the universal persistent-world pack', () => {
    const world = rows.filter(r => r.pack === worldPack().pack.id).map(r => r.id).sort();
    expect(world).toEqual(Object.keys(worldPack().pack.units).sort());
    expect(world.length).toBeGreaterThanOrEqual(535);
  });

  it('maps each unit to an archetype that fits its kind', () => {
    const wrong = rows.filter(r => !(KIND_ARCHETYPES[r.kind] ?? []).includes(r.archetype));
    expect(wrong.map(r => `${r.pack}/${r.id} ${r.kind}->${r.archetype}`)).toEqual([]);
  });

  it('keeps role cues: engineers, harvesters, deployers and transports get their models', () => {
    for (const r of rows) {
      if (r.kind === 'infantry' && r.flags.includes('engineer')) expect(r.archetype, r.id).toBe('engineer');
      if (r.kind === 'vehicle' && r.flags.includes('harvester')) expect(r.archetype, r.id).toBe('harvester');
      if (r.kind === 'vehicle' && r.flags.includes('deploys:') && !r.flags.includes('harvester')) expect(r.archetype, r.id).toBe('mcv');
    }
  });

  it('gives every archetype model team markings, detail and motion', () => {
    for (const a of new Set(rows.map(r => r.archetype))) {
      const m = unitParts(a);
      const team = (m.team?.attributes.position.count ?? 0) + (m.turretTeam?.attributes.position.count ?? 0)
        + m.rig.filter(p => p.team).length;
      expect(team, `${a} team parts`).toBeGreaterThan(0);
      const verts = (m.fixed?.attributes.position.count ?? 0) + (m.team?.attributes.position.count ?? 0);
      expect(verts, `${a} detail`).toBeGreaterThan(300);
      const moves = m.rig.length + (m.rotor ? 1 : 0) + m.emitters.length;
      expect(moves, `${a} motion`).toBeGreaterThan(0);
    }
  });

  it('gives armed archetypes a muzzle to fire from', () => {
    for (const r of rows.filter(r => r.flags.includes('weapon:') && r.archetype !== 'transport' && r.archetype !== 'harvester' && r.archetype !== 'mcv' && r.archetype !== 'engineer')) {
      expect(r.muzzles, `${r.pack}/${r.id} (${r.archetype})`).toBeGreaterThan(0);
    }
  });
});
