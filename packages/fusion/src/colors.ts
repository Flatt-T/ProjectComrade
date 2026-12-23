// Owner colours as players see them (presentation only: never read by the
// simulation, the checksum or snapshots).
//
// A player normally shows their faction's colour. When several players share
// one faction colour - every commander in the persistent world plays the single
// "commander" faction, so all of them were the same grey - each slot gets a
// distinct colour instead, so friend and foe stay readable. Slot-based, so every
// client paints a given player the same way.
import type { Game } from './game.js';

/** Distinct owner finishes, readable on grass, sand, snow and water. */
export const OWNER_PALETTE = [
  '#3d7be0', // blue
  '#d8402f', // red
  '#e8c23a', // yellow
  '#2fb3a8', // teal
  '#9b59d0', // purple
  '#ee8a2c', // orange
  '#e8e8e8', // white
  '#d14f9a', // magenta
  '#8fd0ff', // sky
  '#a5683a', // brown
  '#3a3f47', // charcoal
  '#b6d84a', // lime
] as const;

const cache = new WeakMap<Game, { key: string; colors: string[] }>();

/** The colour a player's units, buildings and radar blips are painted in. */
export function playerColor(game: Game, slot: number): string {
  const key = game.players.map(p => p.color).join(',');
  let c = cache.get(game);
  if (!c || c.key !== key) {
    const counts = new Map<string, number>();
    for (const p of game.players) counts.set(p.color, (counts.get(p.color) ?? 0) + 1);
    c = { key, colors: game.players.map((p, i) => (counts.get(p.color) ?? 0) > 1 ? OWNER_PALETTE[i % OWNER_PALETTE.length] : p.color) };
    cache.set(game, c);
  }
  return c.colors[slot] ?? '#999999';
}
