// F3D ENG-023..ENG-026: `fusion-bridge-v1` rules and per-bridge simulation
// state. Geometry (deck cells, spans, huts) is static and regenerates from the
// map preset; this state is what changes and is snapshotted and checksummed.
//
// Values are the contract's proposed defaults (world-art/02_terrain_and_bridges
// _contract.md), recorded here as one versioned profile so a rebalance is an
// explicit rules change, not a silent edit.
export const BRIDGE_V1 = {
  version: 'fusion-bridge-v1',
  spanHp: 2400,
  /** Credits per destroyed span. */
  rebuildCost: 600,
  /** Partial repair: ceil(missing HP of surviving spans / divisor) credits. */
  repairDivisor: 4,
  /** Ticks for a job that rebuilds any destroyed span; otherwise repairTicks. */
  rebuildTicks: 450,
  repairTicks: 150,
  /** A completion blocked by an occupant is rechecked each tick up to this long, then cancelled. */
  blockedTimeoutTicks: 300,
  /** Refuge search radius for a protected occupant when its span collapses. */
  refugeRadius: 8,
  /** Support loss unresolved this long is escalated to the world authority (60 s at 15 Hz). */
  supportLossEscalateTicks: 900,
} as const;

export interface BridgeJob {
  /** Per-bridge sequence, so duplicate completions are idempotent. */
  id: number;
  owner: number;
  /** Span positions (in layout order) this job restores. */
  targets: number[];
  cost: number;
  startTick: number;
  endTick: number;
  /** Tick completion first found the rebuilt volume occupied, or -1. */
  blockedSince: number;
}

export interface BridgeState {
  id: number;
  /** HP per span, in layout order. */
  spans: number[];
  job: BridgeJob | null;
  /** Monotonic topology revision: bumps on every collapse and completed rebuild. */
  revision: number;
  jobSeq: number;
}

export type SpanCondition = 'intact' | 'damaged' | 'destroyed' | 'rebuilding';

export function spanCondition(state: BridgeState, k: number): SpanCondition {
  const hp = state.spans[k];
  if (hp <= 0) return state.job?.targets.includes(k) ? 'rebuilding' : 'destroyed';
  return hp * 2 > BRIDGE_V1.spanHp ? 'intact' : 'damaged';
}

/** What a repair job would restore and cost now; null when nothing needs repair. */
export function bridgeQuote(state: BridgeState): { targets: number[]; cost: number; ticks: number } | null {
  const targets: number[] = [];
  let destroyed = 0, missing = 0;
  state.spans.forEach((hp, k) => {
    if (hp >= BRIDGE_V1.spanHp) return;
    targets.push(k);
    if (hp <= 0) destroyed++; else missing += BRIDGE_V1.spanHp - hp;
  });
  if (!targets.length) return null;
  return {
    targets,
    cost: destroyed * BRIDGE_V1.rebuildCost + Math.ceil(missing / BRIDGE_V1.repairDivisor),
    ticks: destroyed ? BRIDGE_V1.rebuildTicks : BRIDGE_V1.repairTicks,
  };
}

/** A durable entry-bank berth held for a protected bridge occupant (reserved refuge). */
export interface Refuge {
  /** Transaction id, unique per game. */
  tx: number;
  /** The protected root (a unit, or protected cargo of a vulnerable carrier). */
  entity: number;
  bridge: number;
  /** Entry endpoint cell the berth was chosen from. */
  end: number;
  berth: number;
  tick: number;
}

/** A protected entity whose berth was unavailable at collapse: fenced, retried each tick. */
export interface SupportLoss { entity: number; bridge: number; tick: number; tx: number; escalated?: boolean }

export interface BridgeEvent {
  tick: number;
  kind: 'collapse' | 'jobStart' | 'jobAbort' | 'jobDone' | 'refugeReserved' | 'refugeReleased' | 'refugeDenied'
    | 'refuge' | 'supportLoss' | 'supportLossResolved' | 'recoveryEscalated' | 'refugeMissing';
  bridge: number;
  span?: number;
  entity?: number;
  owner?: number;
  by?: number;
  cell?: number;
  cost?: number;
  job?: number;
  tx?: number;
  reason?: string;
}
