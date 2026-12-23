// PW38: pure helpers for the persistent-world HUD — item names, the reason a
// placement was refused, and the one next step a player should take. Kept free
// of React and the renderer so the wording is unit-tested and stays in step
// with the engine's own rules (Game.placeBlock, production queues, recovery).
import type { PlaceBlock, RulePack } from '../../../packages/fusion/src/index';

/** Display name for a sidebar item, including upgrades and Starport orders. */
export function itemName(pack: RulePack, item: string): string {
  const base = item.replace(/^(upgrade|starport):/, '');
  const name = (pack.units[base] ?? pack.structures[base])?.name ?? base;
  return item.startsWith('upgrade:') ? `Upgrade ${name}` : name;
}

/** Player-facing text for each engine placement rule. */
export const PLACE_TEXT: Record<PlaceBlock, string> = {
  unknown: 'This building is not available here',
  compoundCap: 'You already hold the most construction yards allowed',
  bounds: 'Part of the footprint is off the map',
  occupied: 'Something already stands here',
  uneven: 'The ground is uneven — keep the footprint on one level',
  corridor: 'Roads, bridges and berths must stay open',
  needsWater: 'This building must stand on water',
  terrain: 'The ground here cannot be built on',
  concrete: 'There is already concrete here',
  unit: 'Units are in the way — move them first',
  range: 'Too far from your buildings — place it closer to your base',
};

/** What the HUD knows about the player's base, sampled from the local sim. */
export interface HudFacts {
  connected: boolean;
  recovering: boolean;
  /** Standing own structures (floors and walls excluded). */
  structures: number;
  /** Own units that deploy into a construction yard (MCVs). */
  mcvs: number;
  powerGen: number;
  powerUse: number;
  hasRefinery: boolean;
  /** Structure or defence finished and waiting to be placed. */
  readyToPlace: string | null;
  /** Placement mode is armed. */
  placing: boolean;
  /** Something can be trained in the infantry tab. */
  canTrainInfantry: boolean;
  /** Anything is queued or building in any tab. */
  building: boolean;
}

/**
 * The single most useful next action, or null when the base is running.
 * Order matters: connection first, then recovery, then the build chain the
 * starter base actually needs (yard → power → refinery → barracks).
 */
export function nextStep(f: HudFacts): string | null {
  if (!f.connected) return 'Reconnecting — your orders will resume when the link is back.';
  if (f.placing) return null;
  if (f.readyToPlace) return `${f.readyToPlace} is ready — choose it in the build list, then click the map to place it.`;
  if (f.structures === 0) {
    if (f.mcvs > 0) return 'Select your MCV, then click it again (or press D) to set up your construction yard.';
    return f.recovering ? 'Protected recovery: your MCV is on its way back to your compound.' : 'You have no base here. Leave the region to return to your home compound.';
  }
  if (f.recovering) return 'Protected recovery: rebuild your yard, power, refinery and barracks, then end recovery when ready.';
  if (f.powerGen <= 0 && !f.building) return 'Build a power plant (Base tab) — most buildings need power to work.';
  if (f.powerUse > f.powerGen) return `Low power (${f.powerGen}/${f.powerUse}) — production slows. Build another power plant.`;
  if (!f.hasRefinery && !f.building) return 'Build a refinery (Base tab) so harvesters can earn credits.';
  if (!f.canTrainInfantry && !f.building) return 'Build barracks (Base tab) to train infantry.';
  return null;
}
