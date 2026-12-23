import { describe, expect, it } from 'vitest';
import { Game, OWNER_PALETTE, PACKS, WORLDGEN_DEFAULT, playerColor, worldgenSpecFor } from '../../packages/fusion/src/index';
import { worldPack } from '../../packages/fusion/src/worldpack';

describe('PW37 owner colours', () => {
  it('paints every persistent-world commander differently, though they share one faction', () => {
    const pack = worldPack().pack;
    const game = new Game({
      pack, mapId: 'worldgen', seed: 7, worldgen: worldgenSpecFor(pack, WORLDGEN_DEFAULT, 7),
      players: [0, 1, 2].map(i => ({ name: `P${i}`, faction: 'commander', ai: false })),
    });
    expect(new Set(game.players.map(p => p.color)).size).toBe(1);
    const shown = game.players.map(p => playerColor(game, p.slot));
    expect(new Set(shown).size).toBe(3);
    expect(shown).toEqual(OWNER_PALETTE.slice(0, 3));
  });

  it('keeps faction colours where the players already differ', () => {
    const td = PACKS.td;
    const game = new Game({ pack: td, mapId: td.maps[0].id, seed: 3, players: td.factions.slice(0, 2).map(f => ({ name: f.name, faction: f.id, ai: false })) });
    expect(game.players.map(p => playerColor(game, p.slot))).toEqual(game.players.map(p => p.color));
  });

  it('never changes simulation state', () => {
    const pack = worldPack().pack;
    const game = new Game({
      pack, mapId: 'worldgen', seed: 7, worldgen: worldgenSpecFor(pack, WORLDGEN_DEFAULT, 7),
      players: [0, 1].map(i => ({ name: `P${i}`, faction: 'commander', ai: false })),
    });
    const before = game.checksum();
    playerColor(game, 0); playerColor(game, 1);
    expect(game.checksum()).toBe(before);
    expect(game.players[0].color).toBe('#8a8f98');
  });
});
