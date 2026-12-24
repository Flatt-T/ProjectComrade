// Persistent-world ("MMO beta") contracts: versioned protocol, identities, commands,
// authoritative results, operations, protection states and the rules profile.
//
// This module is deliberately separate from the classic room/lockstep contracts in
// index.ts: a persistent command is never a classic match message, and classic four-seat
// limits do not apply. Everything a client sends is an *intent* — the region authority
// decides credits, ownership, health, shields and outcomes (COMRADE 14 §5, COMRADE 18 §2.2).
//
// Wire counters (event sequences, ticks, epochs, balances) are decimal strings, never
// JSON numbers: they can exceed JavaScript's safe integer range (COMRADE 14 §5).
import { Faction, Loadout, parseLoadout } from './index.js';

export const MMO_PROTOCOL = 'comrade.mmo.v1' as const;
export const MMO_RULESET_ID = 'persistent_world' as const;
export const MMO_RULESET_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Identities and counters
// ---------------------------------------------------------------------------

/** Opaque durable identifiers. Accounts reuse the platform's account UUID. */
export type MmoId = string;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (x: unknown): x is MmoId => typeof x === 'string' && UUID.test(x);

/**
 * A counter that may exceed Number.MAX_SAFE_INTEGER: a non-negative decimal string,
 * at most signed-bigint range (COMRADE 14 §5 parseCounter). Serialize with BigInt(x).toString().
 */
export type Counter = string;
const COUNTER = /^(0|[1-9][0-9]{0,18})$/;
export const MAX_COUNTER = 9223372036854775807n;
export function parseCounter(value: unknown): Counter {
  if (typeof value !== 'string' || !COUNTER.test(value) || BigInt(value) > MAX_COUNTER) {
    throw new Error('INVALID_COUNTER');
  }
  return value;
}
export const counter = (n: bigint | number): Counter => {
  const v = BigInt(n);
  if (v < 0n || v > MAX_COUNTER) throw new Error('COUNTER_RANGE');
  return v.toString();
};

// ---------------------------------------------------------------------------
// Rules profile: every COMRADE 18 tunable lives here, never in code paths.
// ---------------------------------------------------------------------------

/**
 * The persistent-mode rules profile. Values marked (tunable) in COMRADE 18 are the
 * approved starting defaults; unspecified magnitudes are implementation choices recorded
 * in docs/persistent-world/DECISIONS.md §D. Profiles are versioned data, validated on
 * the wire — a region pins the profile version it was created under.
 */
/** THU-2944 territory claims: what walls and defences closing a perimeter are worth. */
export interface MmoTerritoryRules {
  recomputeTicks: number; linkCells: number; minCells: number;
  incomePer100CellsPerMinute: number; maxIncomeCells: number;
  homeRepairPercentPerMinute: number; homeArmourPercent: number; intruderSlowPercent: number;
}
/** THU-2944 sect doctrine: compensation for lower-class arms, upkeep for top-class arms. */
export interface MmoDoctrineRules {
  fullDeficitPercent: number;
  maxCostDiscountPercent: number; maxBuildSpeedPercent: number; maxMoveSpeedPercent: number;
  maxSightCells: number; maxFieldRepairPercentPerMinute: number; maxVeterancyPercent: number;
  fullSurplusPercent: number; maxUpkeepSurchargePercent: number;
}

export interface MmoRulesProfile {
  version: number;
  /** Milliseconds after the last live socket before a player counts as offline. */
  offlineAfterMs: number;
  /** Window in which dealing or taking player-vs-player damage marks a compound in battle. */
  battleWindowMs: number;
  /** Free nightly shield allowance per day, seconds; consumed before earned hours. */
  nightlyShieldSeconds: number;
  /** Earned-shield income cap per day from objectives and crates combined, seconds. */
  earnedShieldDailyCapSeconds: number;
  /** Newcomer setup protection: online milliseconds required to complete it. */
  setupProtectionOnlineMs: number;
  /** Newcomer protection lapses this long after first spawn regardless of online time. */
  setupProtectionLapseMs: number;
  /** Credits multiplier over the pack's standard skirmish start for the starter grant. */
  starterCreditsMultiplier: number;
  /** Minimum cell distance between a newcomer spawn and every existing player's
   *  live assets (PW11 practical travel separation). */
  spawnSeparationCells: number;
  /** Maximum compounds (deployed construction yards) one player may hold. */
  maxCompounds: number;
  /** Target minutes of sustained assault to level a developed base (lower/upper bound). */
  baseLevelMinutes: { min: number; max: number };
  /** Army supply cap per player and upkeep credits per supply point per minute. */
  armySupply: { cap: number; upkeepPerPointPerMinute: number };
  /** Recovery: only these structure roles may be built while recovering. */
  recoveryBuildRoles: string[];
  /** Recovery: maximum banked-credit accrual while protected, credits. */
  recoveryCreditCap: number;
  /** Recovery milestone: one power structure plus one barracks-equivalent. */
  recoveryMilestone: { power: number; barracks: number };
  /** Salvage: percent of build cost dropped, and decay time in seconds. */
  salvage: { percentOfCost: number; decaySeconds: number };
  /** Capturable sites per region (min/max neutral sites generated). */
  sitesPerRegion: { min: number; max: number };
  /** Capturable sites (PW24): presence-based capture, hold perks and decay.
   *  Optional for profiles pinned before PW24; consumers fall back to
   *  MMO_SITES_DEFAULT. */
  sites?: {
    /** Hostile unit-ticks inside the radius needed to flip ownership. */
    captureTicks: number;
    captureRadiusCells: number;
    /** Capture progress lost per tick without hostile presence. */
    decayPerTick: number;
    /** Credits per in-game minute paid to the income-site holder. */
    incomeCreditsPerMinute: number;
    /** HP restored per in-game minute to the holder's structures near a depot site. */
    depotRepairHpPerMinute: number;
    depotRadiusCells: number;
    /** Ticks between tech-site upgrade grants to the holder. */
    techGrantTicks: number;
  };
  /** Ladder points (PW24): awards derived from journaled sim events.
   *  Optional for profiles pinned before PW24; consumers fall back to
   *  MMO_LADDER_DEFAULT. */
  ladder?: {
    /** Points per 100 credits of salvage collected. */
    salvagePointsPer100Credits: number;
    /** Points per in-game minute a player or alliance holds a site. */
    siteHoldPointsPerMinute: number;
    /** Points awarded when a contested site capture is repelled. */
    defencePoints: number;
    /** Points awarded to the capturing player for taking a site (objectives). */
    capturePoints: number;
  };
  /** Transport capacities (COMRADE 18 §3.8). */
  transport: {
    seaLandingCraft: { capacityMcv: number; capacityCarrier: number; capacityVehicles: number };
    heavyAirlift: { capacityMcv: number; capacityCarrier: number };
  };
  /** Alliance membership cap. */
  allianceMaxMembers: number;
  /** Anti-snowball: power-score ratio below which a victim yields no salvage or ladder points. */
  powerScoreSalvageFloorRatio: number;
  /** Structure durability multiplier against unit damage (persistent pacing, PW23). */
  structureHpMultiplier: number;
  /** Power-score weights: asset build cost is weighted per kind; tech counts upgrade levels. */
  powerScoreWeights: { structure: number; unit: number; tech: number };
  /** Frontier spawn: a region is a valid newcomer spawn while its strongest member's
   *  power score stays within this ratio of the joiner's baseline score. */
  spawnRegionPowerBandRatio: number;
  /** Baseline power score assumed for a player with no scored assets yet (starter grant). */
  spawnCohortBaselineScore: number;
  /** Reward catalogue (COMRADE 18 §3.4/§3.10). */
  rewards: {
    dailyObjectives: number;
    dailyObjectiveShieldSeconds: number;
    weeklyObjectiveShieldSeconds: number;
    notificationShieldWarningMinutes: number;
  };
  /** Shield boundary radius in map cells around each construction yard (PW10). */
  shieldRadiusCells: number;
  /** Frontier world generation tuning (PW16). Optional for profiles pinned
   *  before PW16; consumers fall back to MMO_WORLDGEN_DEFAULT. Terrain ids are
   *  resolved from the pack — the profile carries sizes and densities only. */
  worldgen?: {
    width: number; height: number; seaLevel: number;
    rivers: number; resourceClusters: number; resourceRadius: number;
    spawnSitesMin: number; maxAttempts: number;
    /** F3D bridges per new frontier region (omitted: the service default). */
    bridges?: number;
  };
  /** THU-2944: sect doctrine and territory economy (absent: off). */
  economy?: { territory?: MmoTerritoryRules; doctrines?: MmoDoctrineRules };
  /** Hibernation look-ahead for inbound transfers, milliseconds. */
  hibernateInboundLookaheadMs: number;
  /** Minimum time a region stays awake before it may hibernate again (anti-thrash). */
  hibernateMinAwakeMs: number;
  /** Notifications (PW25, COMRADE 18 §3.10): delivery delay, per-scope rate-limit
   *  window, and how close a superweapon target must be to count as "nearby". */
  notifications: {
    delayMs: number;
    windowMs: number;
    superweaponNearbyCells: number;
  };
  /** ADR 015 wallet bridge limits. Optional and deliberately absent from
   *  PERSISTENT_RULES_V1 so pinned profile fingerprints do not change;
   *  consumers fall back to MMO_BRIDGE_DEFAULT. */
  bridge?: MmoBridgeRules;
}

/** ADR 015 §3/§8: exchange rate and export limits for the Stellar wallet bridge. */
export interface MmoBridgeRules {
  /** Sim credits per whole bridged token. Exports must be a multiple of this. */
  creditsPerToken: number;
  /** Smallest export, credits. */
  minExportCredits: number;
  /** Largest single export, credits. */
  maxExportCredits: number;
  /** Rolling 24 h export cap per player (all non-rejected exports), credits. */
  playerDailyExportCredits: number;
  /** Rolling 24 h export cap across the whole world, credits. */
  globalDailyExportCredits: number;
  /** Export cooldown after a wallet is (re)linked, milliseconds. */
  linkCooldownMs: number;
}

export const MMO_BRIDGE_DEFAULT: MmoBridgeRules = {
  creditsPerToken: 100,
  minExportCredits: 1_000,
  maxExportCredits: 50_000,
  playerDailyExportCredits: 100_000,
  globalDailyExportCredits: 5_000_000,
  linkCooldownMs: 24 * 3600 * 1000,
};

/** Validate a bridge rules block (all positive integers, rate-aligned bounds). */
export function parseBridgeRules(value: unknown): MmoBridgeRules {
  const v = object(value);
  const out = { ...MMO_BRIDGE_DEFAULT, ...v } as MmoBridgeRules;
  for (const k of ['creditsPerToken', 'minExportCredits', 'maxExportCredits', 'playerDailyExportCredits',
    'globalDailyExportCredits'] as const) {
    if (!isPosInt(out[k])) throw new Error(`Invalid bridge rule ${k}`);
  }
  if (!isNonNegInt(out.linkCooldownMs)) throw new Error('Invalid bridge rule linkCooldownMs');
  if (out.minExportCredits % out.creditsPerToken || out.maxExportCredits % out.creditsPerToken
    || out.minExportCredits > out.maxExportCredits || out.maxExportCredits > out.playerDailyExportCredits) {
    throw new Error('Inconsistent bridge limits');
  }
  return out;
}

/** COMRADE 18 approved starting defaults (tunable values). */
export const PERSISTENT_RULES_V1: MmoRulesProfile = {
  version: 1,
  offlineAfterMs: 60_000,
  battleWindowMs: 300_000,
  nightlyShieldSeconds: 8 * 3600,
  earnedShieldDailyCapSeconds: 12 * 3600,
  setupProtectionOnlineMs: 3_600_000,
  setupProtectionLapseMs: 86_400_000,
  starterCreditsMultiplier: 2,
  spawnSeparationCells: 48,
  maxCompounds: 3,
  baseLevelMinutes: { min: 20, max: 30 },
  armySupply: { cap: 100, upkeepPerPointPerMinute: 1 },
  recoveryBuildRoles: ['construction-yard', 'power', 'refinery', 'barracks'],
  recoveryCreditCap: 5_000,
  recoveryMilestone: { power: 1, barracks: 1 },
  salvage: { percentOfCost: 25, decaySeconds: 600 },
  sitesPerRegion: { min: 2, max: 4 },
  sites: {
    captureTicks: 150, captureRadiusCells: 6, decayPerTick: 1,
    incomeCreditsPerMinute: 100, depotRepairHpPerMinute: 50,
    depotRadiusCells: 10, techGrantTicks: 13_500,
  },
  ladder: {
    salvagePointsPer100Credits: 1, siteHoldPointsPerMinute: 2, defencePoints: 5,
    capturePoints: 10,
  },
  transport: {
    seaLandingCraft: { capacityMcv: 1, capacityCarrier: 1, capacityVehicles: 5 },
    heavyAirlift: { capacityMcv: 1, capacityCarrier: 1 },
  },
  allianceMaxMembers: 10,
  powerScoreSalvageFloorRatio: 0.5,
  // Calibrated by the PW23 balance harness: a developed (medium) base vs a
  // sustained 20-tank assault takes ~25 min at 25x (small ~14, large ~30).
  structureHpMultiplier: 25,
  powerScoreWeights: { structure: 1, unit: 1, tech: 25 },
  spawnRegionPowerBandRatio: 4,
  spawnCohortBaselineScore: 20_000,
  rewards: {
    dailyObjectives: 3,
    dailyObjectiveShieldSeconds: 2 * 3600,
    weeklyObjectiveShieldSeconds: 10 * 3600,
    notificationShieldWarningMinutes: 30,
  },
  shieldRadiusCells: 18,
  hibernateInboundLookaheadMs: 120_000,
  hibernateMinAwakeMs: 300_000,
  notifications: {
    delayMs: 60_000,
    windowMs: 900_000,
    superweaponNearbyCells: 60,
  },
  // THU-2944: every sect earns its place; held land pays. Mirrors fusion ECONOMY_V1.
  economy: {
    territory: {
      recomputeTicks: 150, linkCells: 2, minCells: 16,
      incomePer100CellsPerMinute: 12, maxIncomeCells: 2500,
      homeRepairPercentPerMinute: 2, homeArmourPercent: 15, intruderSlowPercent: 25,
    },
    doctrines: {
      fullDeficitPercent: 50,
      maxCostDiscountPercent: 30, maxBuildSpeedPercent: 30, maxMoveSpeedPercent: 20,
      maxSightCells: 2, maxFieldRepairPercentPerMinute: 4, maxVeterancyPercent: 100,
      fullSurplusPercent: 100, maxUpkeepSurchargePercent: 50,
    },
  },
  worldgen: { width: 192, height: 192, seaLevel: 118, rivers: 6, resourceClusters: 56, resourceRadius: 8, spawnSitesMin: 16, maxAttempts: 64 },
};

/** Fallbacks for rules profiles pinned before PW24/PW16 added the sections. */
export const MMO_SITES_DEFAULT: NonNullable<MmoRulesProfile['sites']> = PERSISTENT_RULES_V1.sites!;
export const MMO_LADDER_DEFAULT: NonNullable<MmoRulesProfile['ladder']> = PERSISTENT_RULES_V1.ladder!;
export const MMO_WORLDGEN_DEFAULT: NonNullable<MmoRulesProfile['worldgen']> = PERSISTENT_RULES_V1.worldgen!;

// ---------------------------------------------------------------------------
// Capabilities and open decisions (COMRADE 18 §6)
// ---------------------------------------------------------------------------

/** Feature gates a world may enable. An unresolved decision keeps its gate off. */
export interface MmoCapabilities {
  barter: boolean;
  packing: boolean;
  transportSea: boolean;
  transportAir: boolean;
  multiRegion: boolean;
  ladder: boolean;
  notifications: boolean;
  notificationsEmail: boolean;
  allianceChat: boolean;
  mapPings: boolean;
  salvage: boolean;
  capturableSites: boolean;
  objectives: boolean;
  awayReport: boolean;
}

/** The four items COMRADE 18 §6 leaves open. 'open' means the gated feature stays off. */
export type MmoOpenDecision = 'paid_tiers' | 'bridge_rules' | 'engineer_capture' | 'fog_security';
export type MmoDecisionState = Record<MmoOpenDecision, 'open' | 'resolved'>;
export const MMO_OPEN_DECISIONS: MmoOpenDecision[] = ['paid_tiers', 'bridge_rules', 'engineer_capture', 'fog_security'];
export const MMO_DECISIONS_OPEN: MmoDecisionState = {
  paid_tiers: 'open', bridge_rules: 'open', engineer_capture: 'open', fog_security: 'open',
};

/** Everything off — the safe test profile for unresolved branches. */
export const MMO_CAPABILITIES_NONE: MmoCapabilities = {
  barter: false, packing: false, transportSea: false, transportAir: false, multiRegion: false,
  ladder: false, notifications: false, notificationsEmail: false, allianceChat: false,
  mapPings: false, salvage: false, capturableSites: false, objectives: false, awayReport: false,
};

/**
 * Milestone-1 (PW27) starting gates: single region, no economy trades yet, notifications
 * and the away report in, objectives in. Later issues raise individual flags as their
 * mechanics land — a capability is only ever enabled by the issue that implements it.
 */
export const MMO_CAPABILITIES_MILESTONE1: MmoCapabilities = {
  ...MMO_CAPABILITIES_NONE,
  notifications: true, allianceChat: true, mapPings: true, objectives: true, awayReport: true,
};

export interface MmoWorldConfig {
  protocol: typeof MMO_PROTOCOL;
  rulesetId: typeof MMO_RULESET_ID;
  rulesetVersion: number;
  profile: MmoRulesProfile;
  capabilities: MmoCapabilities;
  decisions: MmoDecisionState;
}

const isBool = (x: unknown): x is boolean => typeof x === 'boolean';
const isPosInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
const isNonNegInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

const PERCENT = (x: unknown) => isNonNegInt(x) && (x as number) <= 100;
function economyValid(e: MmoRulesProfile['economy']): boolean {
  if (!e || typeof e !== 'object') return false;
  const t = e.territory, d = e.doctrines;
  if (t !== undefined && (!isPosInt(t.recomputeTicks) || !isNonNegInt(t.linkCells) || t.linkCells > 8 || !isPosInt(t.minCells)
    || !isNonNegInt(t.incomePer100CellsPerMinute) || !isPosInt(t.maxIncomeCells)
    || !PERCENT(t.homeRepairPercentPerMinute) || !PERCENT(t.homeArmourPercent) || !PERCENT(t.intruderSlowPercent) || t.intruderSlowPercent > 90)) return false;
  if (d !== undefined && (!isPosInt(d.fullDeficitPercent) || d.fullDeficitPercent > 100 || !PERCENT(d.maxCostDiscountPercent)
    || d.maxCostDiscountPercent > 90 || !isNonNegInt(d.maxBuildSpeedPercent) || !isNonNegInt(d.maxMoveSpeedPercent)
    || !isNonNegInt(d.maxSightCells) || d.maxSightCells > 8 || !PERCENT(d.maxFieldRepairPercentPerMinute)
    || !isNonNegInt(d.maxVeterancyPercent) || !isPosInt(d.fullSurplusPercent) || !isNonNegInt(d.maxUpkeepSurchargePercent))) return false;
  return true;
}

function parseProfile(value: unknown): MmoRulesProfile {
  const v = object(value);
  const p = { ...PERSISTENT_RULES_V1, ...v } as MmoRulesProfile;
  if (!isPosInt(v.version)) throw new Error('Invalid rules profile version');
  for (const key of ['offlineAfterMs', 'battleWindowMs', 'setupProtectionOnlineMs', 'setupProtectionLapseMs',
    'starterCreditsMultiplier', 'spawnSeparationCells', 'maxCompounds', 'recoveryCreditCap', 'earnedShieldDailyCapSeconds',
    'nightlyShieldSeconds', 'armySupply', 'baseLevelMinutes', 'recoveryMilestone', 'salvage',
    'sitesPerRegion', 'transport', 'rewards', 'hibernateInboundLookaheadMs', 'hibernateMinAwakeMs', 'powerScoreSalvageFloorRatio',
    'notifications',
    'structureHpMultiplier', 'powerScoreWeights', 'spawnRegionPowerBandRatio', 'spawnCohortBaselineScore',
    'allianceMaxMembers', 'recoveryBuildRoles'] as const) {
    if (v[key] === undefined) throw new Error(`Rules profile missing ${key}`);
  }
  if (!isNonNegInt(p.offlineAfterMs) || !isNonNegInt(p.battleWindowMs)
    || !isNonNegInt(p.setupProtectionOnlineMs) || !isNonNegInt(p.setupProtectionLapseMs)
    || !isPosInt(p.starterCreditsMultiplier) || !isPosInt(p.spawnSeparationCells) || !isPosInt(p.maxCompounds)
    || !isNonNegInt(p.recoveryCreditCap) || !isNonNegInt(p.nightlyShieldSeconds)
    || !isNonNegInt(p.earnedShieldDailyCapSeconds) || !isNonNegInt(p.hibernateInboundLookaheadMs)
    || !isNonNegInt(p.hibernateMinAwakeMs)
    || !isNonNegInt(p.allianceMaxMembers)
    || typeof p.powerScoreSalvageFloorRatio !== 'number' || p.powerScoreSalvageFloorRatio <= 0 || p.powerScoreSalvageFloorRatio > 1
    || !Array.isArray(p.recoveryBuildRoles) || p.recoveryBuildRoles.length > 16 || p.recoveryBuildRoles.length === 0
    || p.recoveryBuildRoles.some(r => typeof r !== 'string' || !/^[a-z-]{2,32}$/.test(r))
    || !isPosInt(p.baseLevelMinutes?.min) || !isPosInt(p.baseLevelMinutes?.max) || p.baseLevelMinutes.min > p.baseLevelMinutes.max
    || !isNonNegInt(p.armySupply?.cap) || !isNonNegInt(p.armySupply?.upkeepPerPointPerMinute)
    || !isPosInt(p.recoveryMilestone?.power) || !isPosInt(p.recoveryMilestone?.barracks)
    || !isPosInt(p.salvage?.percentOfCost) || p.salvage.percentOfCost > 100 || !isPosInt(p.salvage?.decaySeconds)
    || !isPosInt(p.sitesPerRegion?.min) || !isPosInt(p.sitesPerRegion?.max) || p.sitesPerRegion.min > p.sitesPerRegion.max
    || (p.sites !== undefined && (!isPosInt(p.sites.captureTicks) || !isPosInt(p.sites.captureRadiusCells)
      || !isNonNegInt(p.sites.decayPerTick) || !isPosInt(p.sites.incomeCreditsPerMinute)
      || !isNonNegInt(p.sites.depotRepairHpPerMinute) || !isPosInt(p.sites.depotRadiusCells)
      || !isPosInt(p.sites.techGrantTicks)))
    || (p.ladder !== undefined && (!isNonNegInt(p.ladder.salvagePointsPer100Credits)
      || !isNonNegInt(p.ladder.siteHoldPointsPerMinute) || !isNonNegInt(p.ladder.defencePoints)
      || !isNonNegInt(p.ladder.capturePoints)))
    || !isPosInt(p.transport?.seaLandingCraft?.capacityMcv) || !isPosInt(p.transport?.seaLandingCraft?.capacityCarrier)
    || !isPosInt(p.transport?.seaLandingCraft?.capacityVehicles)
    || !isPosInt(p.transport?.heavyAirlift?.capacityMcv) || !isPosInt(p.transport?.heavyAirlift?.capacityCarrier)
    || !isPosInt(p.rewards?.dailyObjectives) || !isPosInt(p.rewards?.dailyObjectiveShieldSeconds)
    || !isPosInt(p.rewards?.weeklyObjectiveShieldSeconds) || !isPosInt(p.rewards?.notificationShieldWarningMinutes)
    || typeof p.structureHpMultiplier !== 'number' || p.structureHpMultiplier < 1 || p.structureHpMultiplier > 100
    || typeof p.powerScoreWeights?.structure !== 'number' || p.powerScoreWeights.structure < 0
    || typeof p.powerScoreWeights?.unit !== 'number' || p.powerScoreWeights.unit < 0
    || typeof p.powerScoreWeights?.tech !== 'number' || p.powerScoreWeights.tech < 0
    || typeof p.spawnRegionPowerBandRatio !== 'number' || p.spawnRegionPowerBandRatio < 1
    || !isNonNegInt(p.spawnCohortBaselineScore)
    || (v.shieldRadiusCells !== undefined && !isPosInt(v.shieldRadiusCells))
    || (p.economy !== undefined && !economyValid(p.economy))
    || !isNonNegInt(p.notifications?.delayMs) || !isPosInt(p.notifications?.windowMs)
    || !isPosInt(p.notifications?.superweaponNearbyCells)
    || (p.worldgen !== undefined && (!isPosInt(p.worldgen.width) || p.worldgen.width < 32 || p.worldgen.width > 256
      || !isPosInt(p.worldgen.height) || p.worldgen.height < 32 || p.worldgen.height > 256
      || !isNonNegInt(p.worldgen.seaLevel) || p.worldgen.seaLevel > 255
      || !isNonNegInt(p.worldgen.rivers) || p.worldgen.rivers > 32
      || !isNonNegInt(p.worldgen.resourceClusters) || p.worldgen.resourceClusters > 512
      || !isPosInt(p.worldgen.resourceRadius) || p.worldgen.resourceRadius > 32
      || !isNonNegInt(p.worldgen.spawnSitesMin)
      || !isPosInt(p.worldgen.maxAttempts) || p.worldgen.maxAttempts > 256))) {
    throw new Error('Invalid rules profile values');
  }
  if (v.bridge !== undefined) p.bridge = parseBridgeRules(v.bridge);
  return p;
}

export function parseMmoWorldConfig(value: unknown): MmoWorldConfig {
  const v = object(value);
  if (v.protocol !== MMO_PROTOCOL) throw new Error('Unsupported MMO protocol');
  if (v.rulesetId !== MMO_RULESET_ID) throw new Error('Unsupported ruleset');
  if (!isPosInt(v.rulesetVersion)) throw new Error('Invalid ruleset version');
  const caps = object(v.capabilities ?? {});
  const capabilities = {} as MmoCapabilities;
  for (const key of ['barter', 'packing', 'transportSea', 'transportAir', 'multiRegion', 'ladder',
    'notifications', 'notificationsEmail', 'allianceChat', 'mapPings', 'salvage',
    'capturableSites', 'objectives', 'awayReport'] as const) {
    if (!isBool(caps[key])) throw new Error(`Missing capability ${key}`);
    capabilities[key] = caps[key];
  }
  // An unresolved decision must keep its capability off: paid tiers may never sell combat
  // power, bridge/engineer/fog behaviour stays at classic defaults until decided.
  const decisions = object(v.decisions ?? {});
  const state = {} as MmoDecisionState;
  for (const key of MMO_OPEN_DECISIONS) {
    if (decisions[key] !== 'open' && decisions[key] !== 'resolved') throw new Error(`Invalid decision state ${key}`);
    state[key] = decisions[key];
  }
  return { protocol: MMO_PROTOCOL, rulesetId: MMO_RULESET_ID, rulesetVersion: v.rulesetVersion, profile: parseProfile(v.profile), capabilities, decisions: state };
}

// ---------------------------------------------------------------------------
// Protection states (COMRADE 11 §3, COMRADE 18 §3.1–3.2, §2.6)
// ---------------------------------------------------------------------------

export type ProtectionKind = 'NEWCOMER' | 'OFFLINE_EARNED' | 'RECOVERY';
export type ProtectionStatus = 'armed' | 'active' | 'ended';

/**
 * One compound's protection record. Times are server-authoritative ISO-8601 instants or
 * millisecond offsets from a trusted epoch; the service never trusts client clocks.
 * `generation` increments on every pause/resume so a stale expiry job cannot consume a
 * paused shield (COMRADE 14 §7).
 */
export interface ProtectionRecord {
  kind: ProtectionKind;
  status: ProtectionStatus;
  compoundId: MmoId;
  ownerId: MmoId;
  generation: Counter;
  /** Newcomer: accumulated *online* milliseconds toward the setup hour. */
  onlineMs: number;
  /** Newcomer: instant the current online stretch began, or null while offline. */
  onlineSinceMs: number | null;
  /** Newcomer: absolute lapse instant after first spawn. */
  lapseAtMs: number | null;
  /** Earned shield: armed selection waiting for the offline transition. */
  armedSeconds: number;
  /** Earned shield: active interval [startedAtMs, endsAtMs). */
  startedAtMs: number | null;
  endsAtMs: number | null;
  /** Recovery: milestone progress toward power + barracks. */
  milestonePower: number;
  milestoneBarracks: number;
}

export function newProtection(kind: ProtectionKind, compoundId: MmoId, ownerId: MmoId, nowMs: number, rules: MmoRulesProfile): ProtectionRecord {
  return {
    kind, status: kind === 'OFFLINE_EARNED' ? 'armed' : 'active',
    compoundId, ownerId, generation: counter(0),
    onlineMs: 0,
    onlineSinceMs: kind === 'NEWCOMER' ? nowMs : null,
    lapseAtMs: kind === 'NEWCOMER' ? nowMs + rules.setupProtectionLapseMs : null,
    armedSeconds: 0,
    startedAtMs: kind === 'OFFLINE_EARNED' ? null : nowMs,
    endsAtMs: null,
    milestonePower: 0, milestoneBarracks: 0,
  };
}

export type ProtectionEvent =
  | { t: 'owner_online'; atMs: number }
  | { t: 'owner_offline'; atMs: number; inBattle: boolean }
  | { t: 'tick'; atMs: number }
  | { t: 'shield_expired'; generation: Counter; atMs: number }
  | { t: 'milestone'; power: number; barracks: number; atMs: number }
  | { t: 'player_end_recovery'; atMs: number }
  | { t: 'player_attack'; atMs: number }
  | { t: 'battle_cleared'; atMs: number };

/**
 * Pure protection state machine. Returns the next record (or the same object when
 * nothing changes). Combat rules that need world state — "in battle", milestone counts —
 * arrive as event fields computed by the region authority; this function only decides
 * what protection does with them. Deterministic and side-effect free so both the service
 * and tests exercise the same transition rules.
 */
export function protectionTransition(rec: ProtectionRecord, event: ProtectionEvent, rules: MmoRulesProfile): ProtectionRecord {
  if (rec.status === 'ended') return rec;
  const next = { ...rec };
  const bump = () => { next.generation = counter(BigInt(next.generation) + 1n); };
  // Effective online time at `atMs`: committed accumulation plus the live stretch.
  const onlineAt = (atMs: number) => next.onlineMs + (next.onlineSinceMs !== null ? Math.max(0, atMs - next.onlineSinceMs) : 0);
  const settleOnline = (atMs: number) => {
    if (next.onlineSinceMs !== null) {
      next.onlineMs = Math.min(rules.setupProtectionOnlineMs, onlineAt(atMs));
      next.onlineSinceMs = null;
    }
  };
  switch (rec.kind) {
    case 'NEWCOMER': {
      if (event.t === 'owner_online') {
        // A new online stretch begins; time only counts while the owner is online.
        // Repeated online events must not restart the stretch and lose elapsed time.
        if (next.onlineSinceMs === null) next.onlineSinceMs = event.atMs;
      } else if (event.t === 'owner_offline' || event.t === 'tick') {
        settleOnline(event.atMs);
      }
      if (event.t === 'tick' || event.t === 'owner_offline' || event.t === 'owner_online') {
        const done = onlineAt(event.atMs) >= rules.setupProtectionOnlineMs
          || (rec.lapseAtMs !== null && event.atMs >= rec.lapseAtMs);
        if (done) { next.status = 'ended'; next.onlineSinceMs = null; break; }
      }
      break;
    }
    case 'OFFLINE_EARNED': {
      if (event.t === 'owner_offline' && rec.status === 'armed') {
        // D5: an earned shield cannot start while the compound is in battle; the armed
        // selection stays armed and starts when the battle clears.
        if (!event.inBattle) {
          next.status = 'active';
          next.startedAtMs = event.atMs;
          next.endsAtMs = event.atMs + rec.armedSeconds * 1000;
          bump();
        }
      } else if (event.t === 'battle_cleared' && rec.status === 'armed') {
        // Handled by the region re-emitting owner_offline semantics; nothing to do here.
      } else if (event.t === 'owner_online' && rec.status === 'active') {
        // Login pauses consumption and preserves unused time.
        const remaining = Math.max(0, (rec.endsAtMs ?? event.atMs) - event.atMs);
        next.armedSeconds = Math.ceil(remaining / 1000);
        next.endsAtMs = null;
        next.status = 'armed';
        bump();
      } else if (event.t === 'shield_expired' && rec.status === 'active'
        && rec.generation === event.generation && event.atMs >= (rec.endsAtMs ?? Infinity)) {
        next.status = 'ended';
        next.armedSeconds = 0;
      } else if (event.t === 'tick' && rec.status === 'active' && rec.endsAtMs !== null && event.atMs >= rec.endsAtMs) {
        next.status = 'ended';
        next.armedSeconds = 0;
      }
      break;
    }
    case 'RECOVERY': {
      if (event.t === 'milestone') {
        next.milestonePower = event.power;
        next.milestoneBarracks = event.barracks;
        if (event.power >= rules.recoveryMilestone.power && event.barracks >= rules.recoveryMilestone.barracks) {
          next.status = 'ended';
        }
      } else if (event.t === 'player_end_recovery' || event.t === 'player_attack') {
        // Recovery ends at the milestone, on the player's choice, or at once if the
        // player attacks another player (COMRADE 18 §2.6). No timeout.
        next.status = 'ended';
      }
      break;
    }
  }
  return next;
}

/** Whether a journaled operation may produce the sell-all recovery transition. Only an
 *  ordinary SELL_REFUND of the player's last building (or a defeat) qualifies; PACK,
 *  BARTER and every other operation must never share that trigger (PW-T20/T21). */
export function operationMayTriggerRecovery(kind: MmoOperationKind): boolean {
  return kind === 'SELL_REFUND' || kind === 'DEFEAT' || kind === 'RECOVERY_GRANT';
}

// ---------------------------------------------------------------------------
// Operations: distinct economic/state transitions, never a generic 'sell' flag.
// ---------------------------------------------------------------------------

export type MmoOperationKind =
  | 'SELL_REFUND'      // ordinary sale for game credits; may trigger recovery when it is the last building
  | 'PACK'             // building → dedicated carrier; no refund, no recovery
  | 'UNPACK'           // carrier → deployed building at a valid site
  | 'BARTER'           // allied exchange settled atomically
  | 'DEPLOY'           // MCV/carrier deployment transition
  | 'SELECT_PROTECTION'// owner arms/disarms earned-shield selection (never activates it)
  | 'SHIELD_CONSUME'   // authoritative offline consumption of shield seconds
  | 'NEWCOMER_SPAWN'   // first spawn: starter grant + setup protection
  | 'RECOVERY_GRANT'   // protected minimal MCV after qualifying loss/sell-all
  | 'RECOVERY_TRANSITION' // enter/leave RECOVERY protection
  | 'SALVAGE_SPAWN'    // crates from a destroyed asset
  | 'SITE_CAPTURE'     // capturable site ownership change
  | 'LADDER_AWARD'     // ladder points
  | 'DEFEAT'           // base destroyed: recovery evaluation
  | 'BRIDGE_EXPORT'    // ADR 015: sim credits debited for an on-chain payout
  | 'BRIDGE_IMPORT';   // ADR 015: burned on-chain tokens credited into a region

export type MmoOperation =
  | { kind: 'SELL_REFUND'; entityId: MmoId; compoundId?: MmoId }
  | { kind: 'PACK'; entityId: MmoId }
  | { kind: 'UNPACK'; entityId: MmoId; x: number; y: number }
  | { kind: 'BARTER'; offerId: MmoId }
  | { kind: 'DEPLOY'; entityId: MmoId; x: number; y: number }
  | { kind: 'SELECT_PROTECTION'; compoundId: MmoId; seconds: number }
  | { kind: 'SHIELD_CONSUME'; compoundId: MmoId; seconds: number; generation: Counter }
  | { kind: 'NEWCOMER_SPAWN'; playerId: MmoId; regionId: MmoId; faction: Faction; x: number; y: number }
  | { kind: 'RECOVERY_GRANT'; playerId: MmoId; regionId: MmoId; x: number; y: number }
  | { kind: 'RECOVERY_TRANSITION'; compoundId: MmoId; enter: boolean }
  | { kind: 'SALVAGE_SPAWN'; regionId: MmoId; x: number; y: number; credits: Counter }
  | { kind: 'SITE_CAPTURE'; siteId: MmoId; regionId: MmoId; ownerId: MmoId | null }
  | { kind: 'LADDER_AWARD'; playerId: MmoId; points: Counter; reason: string }
  | { kind: 'DEFEAT'; compoundId: MmoId }
  | { kind: 'BRIDGE_EXPORT'; exportId: MmoId; playerId: MmoId; credits: number }
  | { kind: 'BRIDGE_IMPORT'; importId: MmoId; playerId: MmoId; credits: number };

// ---------------------------------------------------------------------------
// Client intents (commands) — requests, never asserted outcomes.
// ---------------------------------------------------------------------------

/** Simulation-level intents mirror the Fusion command set but address durable entity
 *  ids; the region resolves them to live sim entities at the journal boundary. */
export type MmoSimAction =
  | { t: 'move'; entityIds: MmoId[]; x: number; y: number }
  | { t: 'attackMove'; entityIds: MmoId[]; x: number; y: number }
  | { t: 'attack'; entityIds: MmoId[]; targetId: MmoId; force?: boolean }
  | { t: 'fireAt'; entityIds: MmoId[]; x: number; y: number }
  | { t: 'guard' | 'scatter' | 'stop' | 'deploy'; entityIds: MmoId[] }
  | { t: 'harvest'; entityIds: MmoId[]; x: number; y: number; lock?: boolean }
  | { t: 'enter'; entityIds: MmoId[]; targetId: MmoId }
  /** F3D: send an Engineer to a bridge's repair hut (fusion-bridge-v1). */
  | { t: 'repairBridge'; entityIds: MmoId[]; bridge: number }
  | { t: 'build'; item: string }
  | { t: 'cancel'; item: string }
  | { t: 'place'; item: string; x: number; y: number }
  | { t: 'repair'; entityId: MmoId }
  | { t: 'rally'; x: number; y: number }
  | { t: 'super'; entityId: MmoId; x: number; y: number; x2?: number; y2?: number };

/** Explicit per-member alliance grants (PW09). Membership alone grants nothing;
 *  the leader holds every permission implicitly. Construction is never grantable. */
export interface AlliancePermissions {
  station: boolean;
  reinforce: boolean;
  trade: boolean;
  unitTransfer: boolean;
}

export const NO_ALLIANCE_PERMISSIONS: AlliancePermissions = {
  station: false, reinforce: false, trade: false, unitTransfer: false,
};

/** Persistent-mode economic and social intents. */
export type MmoWorldAction =
  | { t: 'sell'; entityId: MmoId }
  | { t: 'pack'; entityId: MmoId }
  | { t: 'unpack'; entityId: MmoId; x: number; y: number }
  | { t: 'redeploy'; entityId: MmoId; x: number; y: number }
  | { t: 'barterOffer'; offer: BarterOffer }
  | { t: 'barterAccept'; offerId: MmoId }
  | { t: 'barterDecline' | 'barterCancel'; offerId: MmoId }
  | { t: 'selectShield'; compoundId: MmoId; seconds: number }
  | { t: 'clearShield'; compoundId: MmoId }
  | { t: 'endRecovery'; compoundId: MmoId }
  /** End your own newcomer setup protection early, so your forces can fight. */
  | { t: 'endSetupProtection' }
  | { t: 'settle'; regionId: MmoId; faction: Faction; x: number; y: number; loadout?: Loadout }
  | { t: 'chat'; channel: 'region' | 'alliance'; text: string }
  | { t: 'ping'; x: number; y: number }
  | { t: 'objectiveClaim'; objectiveId: MmoId }
  | { t: 'allianceCreate'; name: string }
  | { t: 'allianceInvite'; allianceId: MmoId; playerId: MmoId }
  | { t: 'allianceJoin'; allianceId: MmoId }
  | { t: 'allianceLeave' }
  | { t: 'allianceKick'; playerId: MmoId }
  | { t: 'allianceSetPermissions'; playerId: MmoId; permissions: AlliancePermissions }
  | { t: 'allianceDisband' }
  | { t: 'setAutoRepair'; on: boolean }
  /** THU-2944: grant (or revoke) a player free passage through your claimed territory. */
  | { t: 'setCrossing'; playerId: MmoId; on: boolean }
  /** THU-2944: send credits to a member of your alliance (land-holding alliances only). */
  | { t: 'allianceTrade'; playerId: MmoId; amount: number }
  /** PW18: hand a unit (cargo included) to another region of the same world.
   *  The entity walks to the region edge, then the durable transfer protocol
   *  carries its full state — one stable identity, never duplicated. */
  | { t: 'regionTransfer'; entityId: MmoId; destRegionId: MmoId }
  /** THU-2943 seamless world: carry units across a region edge. The server
   *  resolves the neighbouring region from the world layout — never the client.
   *  `along` is the cell along that edge; `toX`/`toY` the onward target cell on
   *  the far side, in the neighbouring region's coordinates. */
  | { t: 'seamMove'; entityIds: MmoId[]; edge: 'north' | 'south' | 'east' | 'west'; along: number; toX?: number; toY?: number }
  | { t: 'regionTransferCancel'; entityId: MmoId }
  /** PW34: allied Engineer capture consent. The requester asks the building's
   *  current owner; only the owner may accept/decline, and an accepted grant is
   *  one-use, bound to the exact engineer and building. */
  | { t: 'engineerRequest'; engineerId: MmoId; buildingId: MmoId }
  | { t: 'engineerConsent'; requestId: MmoId; decision: 'accept' | 'decline' }
  | { t: 'engineerCancel'; requestId: MmoId }
  /** PW34: durable recovery read — every consent request where the caller is
   *  requester or owner, with its current state, for mount/reconnect. */
  | { t: 'engineerConsentList' }
  /** ADR 015: move `credits` of this region's sim credits out to the player's
   *  linked Stellar wallet. The sim debits all-or-nothing before any payout. */
  | { t: 'bridgeExport'; exportId: MmoId; credits: number }
  /** ADR 015: credit a confirmed (already burned) import into this region. */
  | { t: 'bridgeClaim'; importId: MmoId };

export type MmoAction = MmoSimAction | MmoWorldAction;

// ---------------------------------------------------------------------------
// Durable entity identity bridge (PW08)
// ---------------------------------------------------------------------------
//
// Sim commands address live engine entity ids (small integers); the wire contract
// requires uuids. The bridge embeds 64 bits of the region id plus the full sim id
// into a uuid, so the durable id is stable for the entity's whole life (sim ids are
// never reused), contract-valid, and invertible without a lookup table. Explicit
// bound-asset ids (PW26) take precedence in the region runner; this bridge covers
// every entity the sim knows about today.

/** Durable uuid for a live sim entity inside one region. */
export function mmoEntityId(regionId: MmoId, simId: number): MmoId {
  const r = regionId.replace(/-/g, '').slice(0, 16).padEnd(16, '0');
  const s = Math.max(0, Math.floor(simId)).toString(16).padStart(16, '0').slice(-16);
  const h = (r + s).slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Recover the sim entity id from a bridged durable id, or null when foreign/malformed. */
export function mmoSimEntityId(regionId: MmoId, durableId: MmoId): number | null {
  if (!isUuid(durableId)) return null;
  const h = durableId.replace(/-/g, '').toLowerCase();
  const rh = regionId.replace(/-/g, '').slice(0, 16).padEnd(16, '0');
  if (h.slice(0, 16) !== rh) return null;
  const sim = Number.parseInt(h.slice(16), 16);
  return Number.isSafeInteger(sim) && sim >= 0 ? sim : null;
}

/** What one side puts into a barter. Free pricing is the rule: no valuation is imposed. */
export interface BarterItem {
  kind: 'unit' | 'credits' | 'shieldSeconds' | 'powerUp' | 'packedBuilding';
  /** entityId for units/buildings, item id for power-ups, omitted for bulk credits/shield. */
  ref?: MmoId;
  amount: number;
}
export interface BarterOffer {
  offerId: MmoId;
  regionId: MmoId;
  fromId: MmoId;
  toId: MmoId;
  give: BarterItem[];
  want: BarterItem[];
  createdAtMs: number;
  expiresAtMs: number;
}

/** The client → server envelope (COMRADE 14 §5 shape, extended). */
export interface MmoCommandMessage {
  protocol: typeof MMO_PROTOCOL;
  type: 'command';
  commandId: MmoId;
  regionId: MmoId;
  /** Region authority epoch and journal tail the client has seen; stale values are
   *  rejected rather than merged (COMRADE 14 §6). */
  seenEpoch: Counter;
  lastSeenEventSeq: Counter;
  action: MmoAction;
}

export interface MmoSubscribeMessage {
  protocol: typeof MMO_PROTOCOL;
  type: 'subscribe';
  regionId: MmoId;
  seenEpoch: Counter;
  lastSeenEventSeq: Counter;
}

export type MmoClientMessage = MmoCommandMessage | MmoSubscribeMessage;

// ---------------------------------------------------------------------------
// Server → client: snapshot header, events, command results.
// ---------------------------------------------------------------------------

export type MmoCommandStatus = 'received' | 'committed_pending_application' | 'applied' | 'rejected';

export interface MmoCommandResult {
  protocol: typeof MMO_PROTOCOL;
  type: 'commandResult';
  commandId: MmoId;
  status: MmoCommandStatus;
  regionId: MmoId;
  epoch: Counter;
  eventSeq: Counter | null;
  tick: Counter | null;
  /** Present only when status is 'applied'; never echoes client-asserted state. */
  result?: unknown;
  error?: { code: string; message: string };
}

export interface MmoSnapshotHeader {
  protocol: typeof MMO_PROTOCOL;
  type: 'snapshot';
  regionId: MmoId;
  epoch: Counter;
  /** Events the snapshot state already represents; replay starts after this seq. */
  lastAppliedSeq: Counter;
  /** Durable journal tail at snapshot time (may be ahead of lastAppliedSeq). */
  lastCommittedSeq: Counter;
  tick: Counter;
  rulesetVersion: number;
  engineArtifactSha256: string;
  stateSha256: string;
  /** Opaque sim state payload (format owned by the region host). */
  state: unknown;
}

export interface MmoEventMessage {
  protocol: typeof MMO_PROTOCOL;
  type: 'event';
  regionId: MmoId;
  eventSeq: Counter;
  epoch: Counter;
  tick: Counter;
  eventKind: string;
  payload: unknown;
}

export interface MmoWelcomeMessage {
  protocol: typeof MMO_PROTOCOL;
  type: 'welcome';
  playerId: MmoId;
  sessionId: MmoId;
  config: MmoWorldConfig;
  /** Regions this player currently has authority-visible presence in. */
  regions: MmoId[];
  /** The player's slot in each subscribed region's sim (parallel to `regions`). */
  slots?: (number | null)[];
  /** PW33: the region's pinned content fingerprint (engine/pack/rules/worldgen
   *  hashes) so clients can verify they run the same content; null on regions
   *  that predate pinning. */
  fingerprints?: unknown;
}

/** Ephemeral authoritative observation pushed to subscribers (not journaled): the
 *  client compares its own checksum at the same tick and resyncs on mismatch. */
export interface MmoObservationMessage {
  protocol: typeof MMO_PROTOCOL;
  type: 'observation';
  regionId: MmoId;
  epoch: Counter;
  tick: Counter;
  checksum: number;
}

// ---------------------------------------------------------------------------
// Notifications and the away report (PW25, COMRADE 18 §3.10)
// ---------------------------------------------------------------------------

/** Notification kinds the platform can raise. Producers land per issue; the
 *  kind set is the contract, delivery is channel-agnostic. */
export const MMO_NOTIFICATION_KINDS = [
  'compound_under_attack',
  'shield_ending',
  'storage_full',
  'superweapon_nearby',
  'trade_offer',
  'ally_call',
  'objective_done',
  'system',
] as const;
export type MmoNotificationKind = (typeof MMO_NOTIFICATION_KINDS)[number];
export type MmoNotifyChannel = 'inapp' | 'email' | 'push';
export const MMO_NOTIFY_CHANNELS: readonly MmoNotifyChannel[] = ['inapp', 'email', 'push'];

/** Per-channel opt-in. Everything defaults off: no notification is sent without opt-in. */
export interface MmoNotificationPrefs {
  inapp: boolean;
  email: boolean;
  push: boolean;
}
export const MMO_NOTIFY_PREFS_DEFAULT: MmoNotificationPrefs = { inapp: false, email: false, push: false };

export interface MmoNotification {
  notificationId: MmoId;
  playerId: MmoId;
  kind: MmoNotificationKind;
  payload: Record<string, unknown>;
  createdAt: string;
  readAt: string | null;
}

/** Live push to a subscribed socket; also persisted for the away report. */
export interface MmoNotificationMessage {
  protocol: typeof MMO_PROTOCOL;
  type: 'notification';
  notificationId: MmoId;
  kind: MmoNotificationKind;
  payload: Record<string, unknown>;
  createdAt: string;
  regionId: MmoId | null;
}

/** One line of the offline timeline. `eventSeq`/`regionId` locate the journal
 *  range a client can replay to verify the entry against the sim. */
export interface MmoAwayReportEntry {
  at: string;
  kind: string;
  summary: string;
  regionId: MmoId | null;
  eventSeq: Counter | null;
  notificationId: MmoId | null;
}

export interface MmoAwayReport {
  since: string | null;
  until: string;
  entries: MmoAwayReportEntry[];
}

export type MmoServerMessage =
  | MmoWelcomeMessage
  | MmoSnapshotHeader
  | MmoEventMessage
  | MmoCommandResult
  | MmoObservationMessage
  | MmoNotificationMessage
  /** THU-2943: units just across this region's borders, in this region's cells. */
  | { protocol: typeof MMO_PROTOCOL; type: 'borderView'; regionId: string; units: { x: number; y: number; type: string; kind: string; relation: 'own' | 'ally' | 'other'; color: string; hpFrac: number }[];
      /** THU-2943 seam bridges: the neighbours' deck cells near the border, and whether each span is up. */
      decks?: { x: number; y: number; up: boolean }[] }
  | { protocol: typeof MMO_PROTOCOL; type: 'error'; code: string; message: string };

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
  return value as Record<string, unknown>;
}
const cell = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 && x <= 0xffffff;
const str = (x: unknown, max = 512): x is string => typeof x === 'string' && x.length <= max;
const uuid = (x: unknown): x is MmoId => isUuid(x);
const counterField = (x: unknown): x is Counter => { try { parseCounter(x); return true; } catch { return false; } };
const faction = (x: unknown): x is Faction => typeof x === 'string' && /^[a-z0-9-]{2,24}$/.test(x);

const SIM_KINDS = new Set(['move', 'attackMove', 'attack', 'fireAt', 'guard', 'scatter', 'stop', 'deploy', 'harvest', 'enter', 'repairBridge', 'build', 'cancel', 'place', 'repair', 'rally', 'super']);
const WORLD_KINDS = new Set(['sell', 'pack', 'unpack', 'redeploy', 'barterOffer', 'barterAccept', 'barterDecline', 'barterCancel',
  'selectShield', 'clearShield', 'endRecovery', 'endSetupProtection', 'settle', 'chat', 'ping', 'objectiveClaim', 'engineerRequest', 'engineerConsent', 'engineerCancel', 'engineerConsentList',
  'allianceCreate', 'allianceInvite', 'allianceJoin', 'allianceLeave', 'allianceKick',
  'allianceSetPermissions', 'allianceDisband', 'setAutoRepair', 'setCrossing', 'allianceTrade',
  'regionTransfer', 'regionTransferCancel', 'seamMove', 'bridgeExport', 'bridgeClaim']);

function ids(value: unknown, max = 64): value is MmoId[] {
  return Array.isArray(value) && value.length <= max && value.every(uuid);
}

export function parseBarterItem(value: unknown): BarterItem {
  const v = object(value);
  if (!['unit', 'credits', 'shieldSeconds', 'powerUp', 'packedBuilding'].includes(String(v.kind))) throw new Error('Invalid barter item kind');
  if (!isNonNegInt(v.amount) || v.amount > 1_000_000) throw new Error('Invalid barter amount');
  if (v.ref !== undefined && !uuid(v.ref)) throw new Error('Invalid barter item ref');
  if ((v.kind === 'credits' || v.kind === 'shieldSeconds') && v.ref !== undefined) throw new Error('Bulk barter items take no ref');
  return { kind: v.kind as BarterItem['kind'], ref: v.ref as MmoId | undefined, amount: v.amount };
}

export function parseBarterOffer(value: unknown): BarterOffer {
  const v = object(value);
  if (!uuid(v.offerId) || !uuid(v.regionId) || !uuid(v.fromId) || !uuid(v.toId) || !isPosInt(v.createdAtMs) || !isPosInt(v.expiresAtMs)) throw new Error('Invalid barter offer');
  if (!Array.isArray(v.give) || v.give.length > 32 || !Array.isArray(v.want) || v.want.length > 32) throw new Error('Invalid barter offer sides');
  const give = v.give.map(parseBarterItem), want = v.want.map(parseBarterItem);
  if (!give.length && !want.length) throw new Error('Empty barter offer');
  if (v.fromId === v.toId) throw new Error('Cannot barter with yourself');
  return { offerId: v.offerId, regionId: v.regionId, fromId: v.fromId, toId: v.toId, give, want, createdAtMs: v.createdAtMs, expiresAtMs: v.expiresAtMs };
}

export function parseAlliancePermissions(value: unknown): AlliancePermissions {
  const v = object(value);
  for (const k of ['station', 'reinforce', 'trade', 'unitTransfer'] as const) {
    if (typeof v[k] !== 'boolean') throw new Error(`Invalid alliance permission ${k}`);
  }
  return {
    station: v.station as boolean, reinforce: v.reinforce as boolean,
    trade: v.trade as boolean, unitTransfer: v.unitTransfer as boolean,
  };
}

/** Validate one action payload. Returns the typed action or throws. */
export function parseMmoAction(value: unknown): MmoAction {
  const v = object(value);
  const t = String(v.t);
  if (!SIM_KINDS.has(t) && !WORLD_KINDS.has(t)) throw new Error('Unknown MMO action');
  const needIds = () => { if (!ids(v.entityIds)) throw new Error('Action requires entity ids'); };
  const needCell = () => { if (!cell(v.x) || !cell(v.y)) throw new Error('Action requires a cell'); };
  switch (t) {
    case 'move': case 'attackMove': needIds(); needCell(); return { t, entityIds: v.entityIds, x: v.x, y: v.y } as MmoAction;
    case 'attack': needIds(); if (!uuid(v.targetId)) throw new Error('Attack requires a target'); return { t, entityIds: v.entityIds, targetId: v.targetId, force: v.force === true } as MmoAction;
    case 'fireAt': needIds(); needCell(); return { t, entityIds: v.entityIds, x: v.x, y: v.y } as MmoAction;
    case 'guard': case 'scatter': case 'stop': case 'deploy': needIds(); return { t, entityIds: v.entityIds } as MmoAction;
    case 'harvest': needIds(); needCell(); return { t, entityIds: v.entityIds, x: v.x, y: v.y, lock: v.lock === true } as MmoAction;
    case 'enter': needIds(); if (!uuid(v.targetId)) throw new Error('Enter requires a target'); return { t, entityIds: v.entityIds, targetId: v.targetId } as MmoAction;
    case 'repairBridge': needIds(); if (!Number.isInteger(v.bridge) || (v.bridge as number) < 0 || (v.bridge as number) > 255) throw new Error('repairBridge requires a bridge'); return { t, entityIds: v.entityIds, bridge: v.bridge } as MmoAction;
    case 'build': case 'cancel': if (!str(v.item, 64) || !/^[a-z0-9:@-]{1,64}$/.test(v.item)) throw new Error('Invalid item'); return { t, item: v.item } as MmoAction;
    case 'place': if (!str(v.item, 64) || !/^[a-z0-9:@-]{1,64}$/.test(v.item)) throw new Error('Invalid item'); needCell(); return { t, item: v.item, x: v.x, y: v.y } as MmoAction;
    case 'repair': if (!uuid(v.entityId)) throw new Error('Repair requires an entity'); return { t, entityId: v.entityId } as MmoAction;
    case 'rally': needCell(); return { t, x: v.x as number, y: v.y as number } as MmoAction;
    case 'super': if (!uuid(v.entityId)) throw new Error('super requires an entity'); needCell();
      return { t, entityId: v.entityId, x: v.x, y: v.y, x2: v.x2 as number | undefined, y2: v.y2 as number | undefined } as MmoAction;
    case 'sell': case 'pack': if (!uuid(v.entityId)) throw new Error(`${t} requires an entity`); return { t, entityId: v.entityId } as MmoAction;
    case 'unpack': case 'redeploy': if (!uuid(v.entityId)) throw new Error(`${t} requires an entity`); needCell(); return { t, entityId: v.entityId, x: v.x, y: v.y } as MmoAction;
    case 'barterOffer': return { t, offer: parseBarterOffer(v.offer) } as MmoAction;
    case 'barterAccept': case 'barterDecline': case 'barterCancel': if (!uuid(v.offerId)) throw new Error(`${t} requires an offer`); return { t, offerId: v.offerId } as MmoAction;
    case 'selectShield': if (!uuid(v.compoundId) || !isNonNegInt(v.seconds) || v.seconds > 7 * 24 * 3600) throw new Error('Invalid shield selection'); return { t, compoundId: v.compoundId, seconds: v.seconds } as MmoAction;
    case 'endSetupProtection': return { t } as MmoAction;
    case 'clearShield': case 'endRecovery': if (!uuid(v.compoundId)) throw new Error(`${t} requires a compound`); return { t, compoundId: v.compoundId } as MmoAction;
    case 'settle': {
      if (!uuid(v.regionId) || !faction(v.faction)) throw new Error('Invalid settle'); needCell();
      // PW28: universal-world regions settle with a mashup loadout instead of a
      // faction roster. Shape-checked here; the region validates the keys.
      const loadout = v.loadout === undefined ? undefined : parseLoadout(v.loadout);
      return { t, regionId: v.regionId, faction: v.faction, x: v.x, y: v.y, loadout } as MmoAction;
    }
    case 'chat': if (v.channel !== 'region' && v.channel !== 'alliance') throw new Error('Invalid chat channel');
      if (!str(v.text, 500)) throw new Error('Invalid chat text');
      return { t, channel: v.channel as 'region' | 'alliance', text: v.text as string } as MmoAction;
    case 'ping': needCell(); return { t, x: v.x as number, y: v.y as number } as MmoAction;
    case 'objectiveClaim': if (!uuid(v.objectiveId)) throw new Error('objectiveClaim requires an objective'); return { t, objectiveId: v.objectiveId } as MmoAction;
    case 'allianceCreate': if (!str(v.name, 32) || !/^[A-Za-z0-9 _-]{2,32}$/.test(v.name as string)) throw new Error('Invalid alliance name'); return { t, name: v.name as string } as MmoAction;
    case 'allianceInvite': if (!uuid(v.allianceId) || !uuid(v.playerId)) throw new Error('allianceInvite requires alliance and player'); return { t, allianceId: v.allianceId, playerId: v.playerId } as MmoAction;
    case 'allianceJoin': if (!uuid(v.allianceId)) throw new Error('allianceJoin requires an alliance'); return { t, allianceId: v.allianceId } as MmoAction;
    case 'allianceLeave': return { t } as MmoAction;
    case 'allianceKick': if (!uuid(v.playerId)) throw new Error('allianceKick requires a player'); return { t, playerId: v.playerId } as MmoAction;
    case 'allianceSetPermissions': if (!uuid(v.playerId)) throw new Error('allianceSetPermissions requires a player'); return { t, playerId: v.playerId, permissions: parseAlliancePermissions(v.permissions) } as MmoAction;
    case 'allianceDisband': return { t } as MmoAction;
    case 'setAutoRepair': if (typeof v.on !== 'boolean') throw new Error('setAutoRepair requires a boolean'); return { t, on: v.on } as MmoAction;
    case 'setCrossing': if (!uuid(v.playerId) || typeof v.on !== 'boolean') throw new Error('setCrossing requires a player and a boolean'); return { t, playerId: v.playerId, on: v.on } as MmoAction;
    case 'allianceTrade': if (!uuid(v.playerId) || !isPosInt(v.amount) || (v.amount as number) > 1_000_000) throw new Error('allianceTrade requires a player and an amount'); return { t, playerId: v.playerId, amount: v.amount } as MmoAction;
    case 'regionTransfer': if (!uuid(v.entityId) || !uuid(v.destRegionId)) throw new Error('regionTransfer requires entity and destination region'); return { t, entityId: v.entityId, destRegionId: v.destRegionId } as MmoAction;
    case 'seamMove': {
      needIds();
      if (!['north', 'south', 'east', 'west'].includes(v.edge as string)) throw new Error('seamMove requires an edge');
      if (!cell(v.along)) throw new Error('seamMove requires a cell along the edge');
      const onward = v.toX !== undefined || v.toY !== undefined;
      if (onward && (!cell(v.toX) || !cell(v.toY))) throw new Error('seamMove onward target must be a cell');
      return { t, entityIds: v.entityIds, edge: v.edge, along: v.along, ...(onward ? { toX: v.toX, toY: v.toY } : {}) } as MmoAction;
    }
    case 'regionTransferCancel': if (!uuid(v.entityId)) throw new Error('regionTransferCancel requires an entity'); return { t, entityId: v.entityId } as MmoAction;
    case 'engineerRequest':
      if (!uuid(v.engineerId) || !uuid(v.buildingId)) throw new Error('engineerRequest requires engineer and building');
      return { t, engineerId: v.engineerId, buildingId: v.buildingId } as MmoAction;
    case 'engineerConsent':
      if (!uuid(v.requestId) || (v.decision !== 'accept' && v.decision !== 'decline')) throw new Error('engineerConsent requires requestId and decision');
      return { t, requestId: v.requestId, decision: v.decision } as MmoAction;
    case 'engineerCancel':
      if (!uuid(v.requestId)) throw new Error('engineerCancel requires a request');
      return { t, requestId: v.requestId } as MmoAction;
    case 'engineerConsentList': return { t } as MmoAction;
    case 'bridgeExport':
      if (!uuid(v.exportId) || !isPosInt(v.credits) || v.credits > 100_000_000) throw new Error('bridgeExport requires exportId and positive credits');
      return { t, exportId: v.exportId, credits: v.credits } as MmoAction;
    case 'bridgeClaim':
      if (!uuid(v.importId)) throw new Error('bridgeClaim requires an import');
      return { t, importId: v.importId } as MmoAction;
    default: throw new Error('Unknown MMO action');
  }
}

export function parseMmoClientMessage(value: unknown): MmoClientMessage {
  const v = object(value);
  if (v.protocol !== MMO_PROTOCOL) throw new Error('Unsupported MMO protocol');
  if (!uuid(v.regionId)) throw new Error('Missing regionId');
  try { parseCounter(v.seenEpoch); parseCounter(v.lastSeenEventSeq); } catch { throw new Error('Invalid counters'); }
  if (v.type === 'subscribe') {
    return { protocol: MMO_PROTOCOL, type: 'subscribe', regionId: v.regionId as MmoId, seenEpoch: v.seenEpoch as Counter, lastSeenEventSeq: v.lastSeenEventSeq as Counter };
  }
  if (v.type === 'command') {
    if (!uuid(v.commandId)) throw new Error('Missing commandId');
    return {
      protocol: MMO_PROTOCOL, type: 'command', commandId: v.commandId as MmoId, regionId: v.regionId as MmoId,
      seenEpoch: v.seenEpoch as Counter, lastSeenEventSeq: v.lastSeenEventSeq as Counter,
      action: parseMmoAction(v.action),
    };
  }
  throw new Error('Invalid MMO client message');
}

// ---------------------------------------------------------------------------
// Journal event kinds (region_event.event_kind). The durable journal is the ordered
// input stream the sim replays; these names are the contract between coordinator,
// journal writer and snapshot recovery.
// ---------------------------------------------------------------------------

export const MMO_EVENT_KINDS = [
  'command',            // a validated player command applied at a tick boundary
  'scheduled',          // durable deadline (build done, shield expiry, arrival)
  'protection',         // protection transition committed by the authority
  'operation',          // committed SELL_REFUND/PACK/BARTER/... result
  'transfer',           // cross-region handoff stage
  'accrual',            // quiescent-interval arithmetic advance applied at wake (PW22)
  'world',              // world-level fact (site capture, salvage, ladder, objective)
  'seam',               // shots fired across a region seam, applied by the target region (THU-2943)
  'rules',              // a rules section adopted by a live region at one exact tick (THU-2944 economy)
  'visitor',            // a crossing's owner joins the destination roster with no base (THU-2943)
] as const;
export type MmoEventKind = (typeof MMO_EVENT_KINDS)[number];

// ---------------------------------------------------------------------------
// Protection record validator (stored form / snapshot payloads)
// ---------------------------------------------------------------------------

export function parseProtectionRecord(value: unknown): ProtectionRecord {
  const v = object(value);
  if (!['NEWCOMER', 'OFFLINE_EARNED', 'RECOVERY'].includes(String(v.kind))) throw new Error('Invalid protection kind');
  if (!['armed', 'active', 'ended'].includes(String(v.status))) throw new Error('Invalid protection status');
  if (!uuid(v.compoundId) || !uuid(v.ownerId)) throw new Error('Invalid protection owner');
  const gen = parseCounter(v.generation);
  if (!isNonNegInt(v.onlineMs) || (v.onlineSinceMs !== null && !isNonNegInt(v.onlineSinceMs))
    || (v.lapseAtMs !== null && !isNonNegInt(v.lapseAtMs))
    || !isNonNegInt(v.armedSeconds)
    || (v.startedAtMs !== null && !isNonNegInt(v.startedAtMs))
    || (v.endsAtMs !== null && !isNonNegInt(v.endsAtMs))
    || !isNonNegInt(v.milestonePower) || !isNonNegInt(v.milestoneBarracks)) {
    throw new Error('Invalid protection record');
  }
  return {
    kind: v.kind as ProtectionKind, status: v.status as ProtectionStatus,
    compoundId: v.compoundId as MmoId, ownerId: v.ownerId as MmoId, generation: gen,
    onlineMs: v.onlineMs as number, onlineSinceMs: v.onlineSinceMs as number | null,
    lapseAtMs: v.lapseAtMs as number | null, armedSeconds: v.armedSeconds as number,
    startedAtMs: v.startedAtMs as number | null, endsAtMs: v.endsAtMs as number | null,
    milestonePower: v.milestonePower as number, milestoneBarracks: v.milestoneBarracks as number,
  };
}

// ---------------------------------------------------------------------------
// Operation validator (journal payloads are checked before they are committed)
// ---------------------------------------------------------------------------

export function parseMmoOperation(value: unknown): MmoOperation {
  const v = object(value);
  const kind = String(v.kind);
  const uuidField = (k: string) => { if (!uuid(v[k])) throw new Error(`Operation ${kind} requires ${k}`); };
  const cellField = () => { if (!cell(v.x) || !cell(v.y)) throw new Error(`Operation ${kind} requires a cell`); };
  switch (kind) {
    case 'SELL_REFUND': uuidField('entityId'); uuidField('compoundId'); return { kind, entityId: v.entityId, compoundId: v.compoundId } as MmoOperation;
    case 'PACK': uuidField('entityId'); return { kind, entityId: v.entityId } as MmoOperation;
    case 'UNPACK': case 'DEPLOY': uuidField('entityId'); cellField(); return { kind, entityId: v.entityId, x: v.x, y: v.y } as MmoOperation;
    case 'BARTER': uuidField('offerId'); return { kind, offerId: v.offerId } as MmoOperation;
    case 'SELECT_PROTECTION': uuidField('compoundId'); if (!isNonNegInt(v.seconds)) throw new Error('Invalid protection seconds'); return { kind, compoundId: v.compoundId, seconds: v.seconds } as MmoOperation;
    case 'SHIELD_CONSUME': uuidField('compoundId'); if (!isNonNegInt(v.seconds) || !counterField(v.generation)) throw new Error('Invalid shield consume'); return { kind, compoundId: v.compoundId, seconds: v.seconds, generation: v.generation } as MmoOperation;
    case 'NEWCOMER_SPAWN': case 'RECOVERY_GRANT': uuidField('playerId'); uuidField('regionId'); if (!faction(v.faction)) cellField(); return { kind, playerId: v.playerId, regionId: v.regionId, faction: v.faction, x: v.x, y: v.y } as MmoOperation;
    case 'RECOVERY_TRANSITION': uuidField('compoundId'); if (typeof v.enter !== 'boolean') throw new Error('Invalid recovery transition'); return { kind, compoundId: v.compoundId, enter: v.enter } as MmoOperation;
    case 'SALVAGE_SPAWN': uuidField('regionId'); cellField(); if (!counterField(v.credits)) throw new Error('Invalid salvage credits'); return { kind, regionId: v.regionId, x: v.x, y: v.y, credits: v.credits } as MmoOperation;
    case 'SITE_CAPTURE': uuidField('siteId'); uuidField('regionId'); if (v.ownerId !== null) uuidField('ownerId'); return { kind, siteId: v.siteId, regionId: v.regionId, ownerId: v.ownerId } as MmoOperation;
    case 'LADDER_AWARD': uuidField('playerId'); if (!counterField(v.points) || !str(v.reason, 128)) throw new Error('Invalid ladder award'); return { kind, playerId: v.playerId, points: v.points, reason: v.reason } as MmoOperation;
    case 'DEFEAT': uuidField('compoundId'); return { kind, compoundId: v.compoundId } as MmoOperation;
    case 'BRIDGE_EXPORT': uuidField('exportId'); uuidField('playerId'); if (!isPosInt(v.credits)) throw new Error('Invalid bridge credits'); return { kind, exportId: v.exportId, playerId: v.playerId, credits: v.credits } as MmoOperation;
    case 'BRIDGE_IMPORT': uuidField('importId'); uuidField('playerId'); if (!isPosInt(v.credits)) throw new Error('Invalid bridge credits'); return { kind, importId: v.importId, playerId: v.playerId, credits: v.credits } as MmoOperation;
    default: throw new Error('Unknown MMO operation');
  }
}

// ---------------------------------------------------------------------------
// Power score and anti-snowball rules (PW23, COMRADE 18 §2.4/§3.9)
// ---------------------------------------------------------------------------

/** Raw asset totals the engine reports per player; the profile weights turn them
 *  into the power score stored on world membership. */
export interface PowerScoreAssets {
  /** Sum of structure build costs owned. */
  structureCost: number;
  /** Sum of unit build costs owned. */
  unitCost: number;
  /** Total upgrade levels purchased. */
  techLevels: number;
}

export interface PowerScoreWeights {
  structure: number;
  unit: number;
  tech: number;
}

/** Power score = weighted asset and tech worth. Recomputed by the region runner
 *  whenever the asset mix changes and persisted on world_member. */
export function computePowerScore(assets: PowerScoreAssets, weights: PowerScoreWeights): number {
  return Math.max(0, Math.round(
    assets.structureCost * weights.structure
    + assets.unitCost * weights.unit
    + assets.techLevels * weights.tech));
}

/** True when attacking `victimScore` yields no salvage and no ladder points:
 *  the victim is far below the attacker's power score. Not blocked — only the
 *  rewards are suppressed (COMRADE 18 §2.4). A zero-score victim counts as far
 *  below any positive attacker score. */
export function powerScoreMismatch(attackerScore: number, victimScore: number, floorRatio: number): boolean {
  if (attackerScore <= 0) return false;
  return victimScore < attackerScore * floorRatio;
}

/** Whether `region` may host a newcomer whose baseline score is `baselineScore`:
 *  every scored member must stay within the configured power band. Unscored
 *  members (score 0 — not yet computed) do not disqualify the region. */
export function spawnRegionInBand(memberScores: number[], baselineScore: number, bandRatio: number): boolean {
  const baseline = baselineScore > 0 ? baselineScore : 1;
  const ceiling = baseline * bandRatio;
  return memberScores.every(s => s <= 0 || s <= ceiling);
}
