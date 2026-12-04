// Persistent-world economics (THU-2944): why every sect is worth playing, and
// what holding land is worth.
//
// Sect doctrine. A sect fielding lower-class weapons is compensated with
// skills: cheaper and faster unit production, faster movement, longer sight,
// field repair and faster veterancy. A sect fielding top-class weapons pays a
// heavier army upkeep instead. The class is measured, not authored: the median
// firepower of the units a player's loadout can field, per unit kind, against
// the median of every unit of that kind in the pack. So a pack added later is
// classed the day it joins.
//
// Territory. Walls and defensive structures that close a perimeter (with
// impassable rock as a natural border) claim the land inside for their owner,
// or for the owner's whole alliance. A claim pays income every minute, repairs
// and armours its holders at home, slows and exposes intruders, lets the
// holders grant named outsiders free border crossing, and opens credit trade
// between members of a land-holding alliance.
//
// Everything here is a pure function of simulation state and integer maths,
// so every runner, replay and restore computes exactly the same thing.
import type { RulePack, UnitDef, UnitKind } from './rules.js';

export interface TerritoryTuning {
  /** Ticks between claim recomputations. */
  recomputeTicks: number;
  /** Perimeter structures this many cells apart (Chebyshev) still close a border. */
  linkCells: number;
  /** Smallest enclosed area, in cells, that makes a claim. */
  minCells: number;
  /** Credits per 100 claimed cells per in-game minute, shared by the holders. */
  incomePer100CellsPerMinute: number;
  /** Claimed area beyond this earns nothing more. */
  maxIncomeCells: number;
  /** Holders' units and structures inside their claim regain this % of max HP per minute. */
  homeRepairPercentPerMinute: number;
  /** Damage taken by holders' entities inside their claim is reduced by this %. */
  homeArmourPercent: number;
  /** Units inside someone else's claim without crossing rights move this % slower. */
  intruderSlowPercent: number;
}

export interface DoctrineTuning {
  /** Weapon-class deficit (percent below the median) at which bonuses peak. */
  fullDeficitPercent: number;
  maxCostDiscountPercent: number;
  maxBuildSpeedPercent: number;
  maxMoveSpeedPercent: number;
  maxSightCells: number;
  maxFieldRepairPercentPerMinute: number;
  maxVeterancyPercent: number;
  /** Upkeep surcharge for a sect whose weapons are this far above the median. */
  fullSurplusPercent: number;
  maxUpkeepSurchargePercent: number;
}

export interface EconomyTuning {
  territory?: TerritoryTuning;
  doctrines?: DoctrineTuning;
}

export const TERRITORY_V1: TerritoryTuning = {
  recomputeTicks: 150, linkCells: 2, minCells: 16,
  incomePer100CellsPerMinute: 12, maxIncomeCells: 2500,
  homeRepairPercentPerMinute: 2, homeArmourPercent: 15, intruderSlowPercent: 25,
};

export const DOCTRINES_V1: DoctrineTuning = {
  fullDeficitPercent: 50,
  maxCostDiscountPercent: 30, maxBuildSpeedPercent: 30, maxMoveSpeedPercent: 20,
  maxSightCells: 2, maxFieldRepairPercentPerMinute: 4, maxVeterancyPercent: 100,
  fullSurplusPercent: 100, maxUpkeepSurchargePercent: 50,
};

export const ECONOMY_V1: EconomyTuning = { territory: TERRITORY_V1, doctrines: DOCTRINES_V1 };

// ---------------------------------------------------------------- doctrine

/** A player's resolved doctrine: the measured class and what it grants. */
export interface SectDoctrine {
  /** Median firepower of the player's arms against the pack median, percent (100 = median). */
  armsClass: number;
  costDiscount: number;
  buildSpeed: number;
  moveSpeed: number;
  sightCells: number;
  fieldRepair: number;
  veterancy: number;
  upkeepSurcharge: number;
}

export const NEUTRAL_DOCTRINE: SectDoctrine = {
  armsClass: 100, costDiscount: 0, buildSpeed: 0, moveSpeed: 0, sightCells: 0, fieldRepair: 0, veterancy: 0, upkeepSurcharge: 0,
};

const KINDS: UnitKind[] = ['infantry', 'vehicle', 'aircraft', 'naval'];

/** Firepower per in-game minute of a unit's primary weapon (0 for unarmed units). */
export function unitFirepower(pack: RulePack, u: UnitDef): number {
  const w = u.weapon ? pack.weapons[u.weapon] : undefined;
  if (!w || w.damage <= 0 || w.converts || w.suicide) return 0;
  return Math.floor((w.damage * (w.burst ?? 1) * 900) / Math.max(1, w.rof));
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[(s.length - 1) >> 1] : 0;
};

const combatUnits = (pack: RulePack, kind: UnitKind) => Object.values(pack.units)
  .filter(u => u.kind === kind && !u.harvester && !u.deploysTo && u.cost > 0 && unitFirepower(pack, u) > 0)
  .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

const referenceCache = new WeakMap<RulePack, Record<string, number>>();
function reference(pack: RulePack): Record<string, number> {
  let r = referenceCache.get(pack);
  if (!r) {
    r = {};
    for (const k of KINDS) r[k] = median(combatUnits(pack, k).map(u => unitFirepower(pack, u)));
    referenceCache.set(pack, r);
  }
  return r;
}

/**
 * Arms class of everything `canUse` admits: the mean, over the unit kinds the
 * player can field, of their median firepower against the pack's median for
 * that kind. 100 when the player fields no armed units at all.
 */
export function armsClass(pack: RulePack, canUse: (id: string) => boolean): number {
  const ref = reference(pack);
  let sum = 0, n = 0;
  for (const k of KINDS) {
    if (!ref[k]) continue;
    const mine = combatUnits(pack, k).filter(u => canUse(u.id)).map(u => unitFirepower(pack, u));
    if (!mine.length) continue;
    sum += Math.floor((median(mine) * 100) / ref[k]);
    n++;
  }
  return n ? Math.floor(sum / n) : 100;
}

/** What a measured class grants under the tuning. */
export function doctrineFor(cls: number, t: DoctrineTuning): SectDoctrine {
  const deficit = Math.max(0, Math.min(t.fullDeficitPercent, 100 - cls));
  const surplus = Math.max(0, Math.min(t.fullSurplusPercent, cls - 100));
  const k = t.fullDeficitPercent > 0 ? Math.floor((deficit * 1000) / t.fullDeficitPercent) : 0;
  const s = t.fullSurplusPercent > 0 ? Math.floor((surplus * 1000) / t.fullSurplusPercent) : 0;
  const scale = (max: number) => Math.floor((max * k) / 1000);
  return {
    armsClass: cls,
    costDiscount: scale(t.maxCostDiscountPercent),
    buildSpeed: scale(t.maxBuildSpeedPercent),
    moveSpeed: scale(t.maxMoveSpeedPercent),
    sightCells: scale(t.maxSightCells),
    fieldRepair: scale(t.maxFieldRepairPercentPerMinute),
    veterancy: scale(t.maxVeterancyPercent),
    upkeepSurcharge: Math.floor((t.maxUpkeepSurchargePercent * s) / 1000),
  };
}

// ---------------------------------------------------------------- territory

/** Owner value in a territory grid: 0 unclaimed, CONTESTED where claims overlap, else a group key. */
export const CONTESTED = 1;
const ALLY_BASE = 4098;

/** The claim group of a player: their alliance, or themselves alone. */
export const groupKey = (slot: number, ally: number) => (ally >= 0 ? ALLY_BASE + ally : slot + 2);

export interface PerimeterGroup {
  key: number;
  /** Footprint cells of the group's standing walls and defences. */
  cells: number[];
}

/**
 * Claimed land. Each group's perimeter footprint, widened by `linkCells` so
 * small gaps between towers still close, forms a barrier together with
 * impassable rock (`natural`). Land that cannot reach the map edge without
 * crossing a barrier is enclosed; a pocket counts only when it touches the
 * group's own structures and holds at least `minCells`. The pockets and the
 * group's border band are the claim. Where claims overlap the land is
 * contested and nobody's.
 */
export function computeTerritory(w: number, h: number, natural: Uint8Array, groups: PerimeterGroup[], t: TerritoryTuning): Int32Array {
  const owner = new Int32Array(w * h);
  const n = w * h;
  const barrier = new Uint8Array(n);
  const reach = new Uint8Array(n);
  const queue = new Int32Array(n);
  const mark = new Int32Array(n);
  const L = Math.max(0, t.linkCells);
  const claim = (i: number, key: number) => { owner[i] = owner[i] === 0 || owner[i] === key ? key : CONTESTED; };
  for (const g of [...groups].sort((a, b) => a.key - b.key)) {
    if (!g.cells.length) continue;
    barrier.fill(0);
    for (const c of g.cells) {
      const cx = c % w, cy = (c - cx) / w;
      for (let y = Math.max(0, cy - L); y <= Math.min(h - 1, cy + L); y++)
        for (let x = Math.max(0, cx - L); x <= Math.min(w - 1, cx + L); x++) barrier[y * w + x] = 1;
    }
    // Flood from the map edge through everything that is not a barrier.
    reach.fill(0);
    let head = 0, tail = 0;
    const push = (i: number) => { if (!reach[i] && !barrier[i] && !natural[i]) { reach[i] = 1; queue[tail++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (head < tail) {
      const i = queue[head++], x = i % w;
      if (x > 0) push(i - 1);
      if (x < w - 1) push(i + 1);
      if (i >= w) push(i - w);
      if (i < n - w) push(i + w);
    }
    // Enclosed pockets: open, unreached cells, grouped 4-connected.
    mark.fill(0);
    let pocketId = 0, claimed = false;
    for (let s = 0; s < n; s++) {
      if (reach[s] || barrier[s] || natural[s] || mark[s]) continue;
      pocketId++;
      head = 0; tail = 0; queue[tail++] = s; mark[s] = pocketId;
      let touches = false;
      while (head < tail) {
        const i = queue[head++], x = i % w;
        const visit = (j: number) => {
          if (barrier[j]) touches = true;
          else if (!reach[j] && !natural[j] && !mark[j]) { mark[j] = pocketId; queue[tail++] = j; }
        };
        if (x > 0) visit(i - 1);
        if (x < w - 1) visit(i + 1);
        if (i >= w) visit(i - w);
        if (i < n - w) visit(i + w);
      }
      if (!touches || tail < t.minCells) continue;
      claimed = true;
      for (let q = 0; q < tail; q++) claim(queue[q], g.key);
    }
    // A group with any claim also holds its border band.
    if (claimed) for (let i = 0; i < n; i++) if (barrier[i] && !natural[i]) claim(i, g.key);
  }
  return owner;
}

/** Cells claimed by each group key. */
export function claimSizes(owner: Int32Array): Map<number, number> {
  const out = new Map<number, number>();
  for (let i = 0; i < owner.length; i++) {
    const k = owner[i];
    if (k > CONTESTED) out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

/** A group's income for one minute: credits for its claimed area, capped. */
export const claimIncome = (cells: number, t: TerritoryTuning) =>
  Math.floor((Math.min(cells, t.maxIncomeCells) * t.incomePer100CellsPerMinute) / 100);
