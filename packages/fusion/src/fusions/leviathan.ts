// Fusion: Leviathan Isles — the first community-designed fusion.
//
// Paradox: Second Front's nations, teams, land, sea and air forces and superweapons fight over a huge
// archipelago. Each home island holds too little ore to win on; the real wealth is a vast
// deposit on the central island. Sandreach's sand wyrms hunt the open sea and the sands around every
// resource field, so every harvester run and every naval push is a gamble.
import { MapFeature, MapField, MapPreset, RulePack } from '../rules.js';
import { quad } from '../packs/mapkit.js';
import { ra2Pack } from '../packs/ra2.js';

const S = 128;

const leviathanIsles: MapPreset = {
  id: 'leviathan-isles', name: 'Leviathan Isles', width: S, height: S, maxPlayers: 4, base: 'water', roughness: 2,
  description: 'Four home islands with thin ore, a great central island of riches, and sandworms in the sea and on the sands.',
  starts: [{ x: 20, y: 20 }, { x: 107, y: 107 }, { x: 107, y: 20 }, { x: 20, y: 107 }],
  features: [
    // Home islands: a sandy shore around firm ground for the base.
    ...quad<MapFeature>([
      { terrain: 'sand', shape: 'circle', x: 21, y: 21, r: 17 },
      { terrain: 'clear', shape: 'circle', x: 21, y: 21, r: 13 },
      { terrain: 'trees', shape: 'circle', x: 9, y: 30, r: 2 },
      { terrain: 'trees', shape: 'circle', x: 31, y: 9, r: 2 },
      { terrain: 'rough', shape: 'circle', x: 12, y: 12, r: 2 },
      // Sandy spits reaching toward the centre: the home ore sits here, in worm country.
      { terrain: 'sand', shape: 'circle', x: 35, y: 33, r: 6 },
      { terrain: 'sand', shape: 'circle', x: 33, y: 38, r: 3 },
      // Rocky stepping-stone islets between neighbours.
      { terrain: 'clear', shape: 'circle', x: 64, y: 20, r: 4 },
      { terrain: 'sand', shape: 'circle', x: 46, y: 46, r: 3 },
    ], S, S),
    // The great central island: mostly open sand (worms roam it), a little firm ground and cliffs.
    { terrain: 'sand', shape: 'circle', x: 64, y: 64, r: 27 },
    ...quad<MapFeature>([
      { terrain: 'clear', shape: 'circle', x: 52, y: 52, r: 5 },
      { terrain: 'cliff', shape: 'ridge', x: 50, y: 60, x2: 55, y2: 56, r: 1 },
      { terrain: 'rough', shape: 'circle', x: 58, y: 46, r: 2 },
    ], S, S),
  ],
  fields: [
    // Home ore: deliberately not enough.
    ...quad<MapField>([
      { x: 35, y: 33, r: 3, resource: 'ore', amount: 9 },
      { x: 13, y: 26, r: 1, resource: 'gems', amount: 6 },
    ], S, S),
    // The prize.
    { x: 64, y: 64, r: 13, resource: 'ore' },
    { x: 64, y: 64, r: 6, resource: 'gems' },
    ...quad<MapField>([{ x: 56, y: 64, r: 3, resource: 'gems' }], S, S),
  ],
};

const F = 64;

/**
 * F3D first-crossing fixture map: a river splits the field, three two-lane
 * bridges (fusion-bridge-v1) are the only dry crossings, and a raised mesa on
 * each bank is reached by a single ramp. Ships sail under the bridges.
 */
const twinFords: MapPreset = {
  id: 'twin-fords', name: 'Twin Fords', width: F, height: F, maxPlayers: 4, base: 'clear', roughness: 1,
  description: 'A river splits the field. Three bridges are the only dry crossings: blow one with ground fire, rebuild it with an Engineer at its hut. Each bank has a mesa reached by one ramp.',
  starts: [{ x: 9, y: 30 }, { x: 52, y: 30 }, { x: 9, y: 9 }, { x: 52, y: 52 }],
  features: [
    { terrain: 'water', shape: 'ridge', x: 31, y: 0, x2: 31, y2: F - 1, r: 2 },
    { terrain: 'sand', shape: 'ridge', x: 27, y: 0, x2: 27, y2: F - 1, r: 1 },
    { terrain: 'sand', shape: 'ridge', x: 36, y: 0, x2: 36, y2: F - 1, r: 1 },
    { terrain: 'trees', shape: 'circle', x: 6, y: 46, r: 3 },
    { terrain: 'trees', shape: 'circle', x: 56, y: 16, r: 3 },
    { terrain: 'rough', shape: 'circle', x: 20, y: 58, r: 2 },
    { terrain: 'rough', shape: 'circle', x: 44, y: 5, r: 2 },
  ],
  fields: [
    { x: 15, y: 39, r: 3, resource: 'ore' },
    { x: 48, y: 22, r: 3, resource: 'ore' },
    { x: 18, y: 50, r: 2, resource: 'gems' },
    { x: 45, y: 12, r: 2, resource: 'gems' },
  ],
  elevation: {
    mesas: [
      { x: 18, y: 50, r: 4, level: 2, ramps: [{ dx: 1, dy: 0 }] },
      { x: 45, y: 12, r: 4, level: 2, ramps: [{ dx: -1, dy: 0 }] },
    ],
  },
  bridges: [
    { x1: 27, y1: 12, x2: 35, y2: 12 },
    { x1: 27, y1: 30, x2: 35, y2: 30 },
    { x1: 27, y1: 48, x2: 35, y2: 48 },
  ],
};

export const leviathanPack: RulePack = {
  ...ra2Pack,
  id: 'leviathan',
  name: 'Leviathan Isles',
  fidelityNote: 'Fusion: Paradox: Second Front forces on a wyrm-infested archipelago (Sandreach sand wyrms in the sea and on the sands). A community fusion on the Comrade Fusion Engine.',
  maps: [leviathanIsles, twinFords],
  mechanics: {
    ...ra2Pack.mechanics,
    sandworm: { count: 6, speed: 22, sight: 12, damage: 450, appearAfter: 15 * 120, eatChance: 45, habitat: ['water', 'sand'], nearResources: 9 },
  },
};
