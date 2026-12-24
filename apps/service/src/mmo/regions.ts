// Region service (PW08): the service-side owner of RegionRunner instances. It starts
// a runner on demand for a subscribed region, supervises it (bounded restart backoff
// on failure), produces subscription snapshots and exposes the fence subscribers
// need to submit commands. Everything here is inert unless MMO_DATABASE_URL is set.
import { createHash, randomUUID } from 'node:crypto';
import { mmoOne, mmoQuery } from './db.js';
import { getRegion, getSettlement, joinWorld, createPlayer, protectionRegionsForPlayer, recordSignupSignal, MmoStoreError, type RegionRow } from './store.js';
import { RegionRunner, type RegionRunnerOptions } from './runner.js';
import { neighbours } from './border-view.js';
import { armedAtEdge, planSeamFire } from './seam-combat.js';
import type { Edge } from './layout.js';
import { createWorldHandler, pokeProtectionEval, pokeRecoveryEval } from './world.js';
import { authEnabled, mmoGuestPolicy } from '../config.js';
import { PERSISTENT_RULES_V1, MMO_PROTOCOL, MMO_RULESET_VERSION, type MmoSnapshotHeader } from '@comrade/contracts';

export interface RegionIdentity {
  /** Stable account key: platform account uuid for registered users, a derived uuid for guests. */
  accountId: string;
  displayName: string;
  kind: 'account' | 'guest';
  /** PW26: request signals captured at first persistent-world entry (hashed IP, UA). */
  signup?: { ipHash?: string; userAgent?: string };
}

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
/** Deterministic uuid from an arbitrary identity string (guest ids are not uuids). */
export function identityUuid(kind: string, id: string): string {
  const h = sha256(`${kind}:${id}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface SubscriptionSnapshot {
  header: MmoSnapshotHeader;
  /** The runner's live state envelope — restore with restoreGame(state.snapshot, packs). */
  state: { v: 1; seed: number; snapshot: string; bindings: [string, number][]; tick: number };
}

interface RunnerEntry {
  runner: RegionRunner;
  workerId: string;
  startedAt: number;
  restarts: number;
  nextRestartAt: number;
}

const MAX_RESTARTS = 5;
const RESTART_BACKOFF_MS = 5_000;
const WAKE_POLL_MS = 5_000;
/** THU-2943 seam combat: planning cadence, and how long a seam fight holds both regions awake. */
const SEAM_PASS_MS = 1_000;
const SEAM_HOLD_MS = 30_000;
const SEAM_EDGES: Edge[] = ['north', 'south', 'east', 'west'];

export class RegionService {
  private entries = new Map<string, RunnerEntry>();
  // Single-flight: concurrent ensure() calls share one start attempt so a
  // burst of subscribers cannot race acquireRegionLease and orphan a winner.
  private pending = new Map<string, Promise<RunnerEntry | undefined>>();
  // Live subscriber sockets per region (conn id -> presence). Quiescence must
  // see these: a connected newcomer has no settlement row yet, so the durable
  // presence join alone would hibernate the region out from under them.
  private subs = new Map<string, Set<string>>();
  private readonly opts: Omit<RegionRunnerOptions, 'regionId' | 'workerId'>;
  private readonly log: (event: string, data?: Record<string, unknown>) => void;
  private readonly wakePollMs: number;
  private wakeTimer?: ReturnType<typeof setInterval>;
  private seamTimer?: ReturnType<typeof setInterval>;
  private seamBusy = false;
  /** Shooter rate-of-fire memory per "shooterRegion>targetRegion" pair. */
  private seamLastFire = new Map<string, Map<number, number>>();
  /** Regions held awake by a seam engagement, until this time (ms). */
  private seamHold = new Map<string, number>();
  /** PW22 metrics: hibernation/wake accounting for capacity reporting. */
  readonly metrics = {
    wakes: 0,
    wakeLatenciesMs: [] as number[],
    hibernations: 0,
  };

  constructor(options?: {
    runner?: Omit<RegionRunnerOptions, 'regionId' | 'workerId'>;
    log?: (event: string, data?: Record<string, unknown>) => void;
    /** Quiescent-region job wake scan interval. Default 5 s. */
    wakePollMs?: number;
  }) {
    this.opts = options?.runner ?? {};
    this.log = options?.log ?? (() => undefined);
    this.wakePollMs = options?.wakePollMs ?? WAKE_POLL_MS;
  }

  private entryFor(regionId: string, startIfMissing = true): Promise<RunnerEntry | undefined> {
    const inflight = this.pending.get(regionId);
    if (inflight) return inflight;
    const p = this.entryForInner(regionId, startIfMissing).finally(() => {
      if (this.pending.get(regionId) === p) this.pending.delete(regionId);
    });
    this.pending.set(regionId, p);
    return p;
  }

  private async entryForInner(regionId: string, startIfMissing: boolean): Promise<RunnerEntry | undefined> {
    const existing = this.entries.get(regionId);
    if (existing) {
      if (!existing.runner.isFailed && existing.runner.isRunning) return existing;
      // Failed runners restart under bounded backoff — the region row stays 'failed'
      // until a new owner takes it, which is exactly the supervision contract.
      if (existing.runner.isFailed) {
        if (existing.restarts >= MAX_RESTARTS || Date.now() < existing.nextRestartAt) return undefined;
        existing.restarts++;
        existing.nextRestartAt = Date.now() + RESTART_BACKOFF_MS * existing.restarts;
        this.log('region-restart', { regionId, attempt: existing.restarts });
      }
    }
    if (!startIfMissing) return undefined;
    if (existing?.runner.didHibernate) this.metrics.hibernations++;
    const region = await getRegion(regionId);
    if (!region) return undefined;
    const workerId = randomUUID();
    // PW09: durable world actions (alliances, caretaker flag, later protection
    // and barter) resolve through the journaled world handler by default.
    const runner = new RegionRunner({
      ...this.opts, regionId, workerId,
      // Runner diagnostics (restore, tail replay, lease renewal) use the same
      // service log — without this they default to a no-op and start failures
      // are undiagnosable.
      log: this.opts.log ?? this.log,
      liveSubscribers: this.opts.liveSubscribers ?? (rid => this.hasSubscribers(rid) || this.seamHeld(rid)),
      peerGame: rid => this.liveRegion(rid)?.game,
      worldHandler: this.opts.worldHandler ?? createWorldHandler(this.opts.rules ?? PERSISTENT_RULES_V1),
    });
    const entry: RunnerEntry = { runner, workerId, startedAt: Date.now(), restarts: existing?.restarts ?? 0, nextRestartAt: 0 };
    this.entries.set(regionId, entry);
    try {
      await runner.start();
      if (runner.wakeLatencyMs !== undefined) {
        this.metrics.wakes++;
        this.metrics.wakeLatenciesMs.push(runner.wakeLatencyMs);
        if (this.metrics.wakeLatenciesMs.length > 512) this.metrics.wakeLatenciesMs.shift();
      }
    } catch (error) {
      // Only remove the entry if it is still ours — a concurrent start may
      // have already registered a healthy runner for this region.
      if (this.entries.get(regionId) === entry) this.entries.delete(regionId);
      this.log('region-start-failed', {
        regionId,
        error: String(error),
        code: error instanceof MmoStoreError ? error.code : undefined,
        stack: error instanceof Error ? error.stack?.split('\n').slice(0, 6).join(' | ') : undefined,
      });
      throw error;
    }
    return entry;
  }

  /** Ensure the region's runner is live; returns it or undefined when it cannot start. */
  async ensure(regionId: string): Promise<RegionRunner | undefined> {
    return (await this.entryFor(regionId))?.runner;
  }

  /** Progress of a runner that is still starting, or undefined when none is. */
  startingProgress(regionId: string): RegionRunner['startProgress'] | undefined {
    const e = this.entries.get(regionId);
    return e && !e.runner.isRunning && !e.runner.isFailed && this.pending.has(regionId) ? e.runner.startProgress : undefined;
  }

  /** Register/unregister a live subscriber socket for quiescence checks. */
  addSubscriber(regionId: string, connId: string): void {
    let set = this.subs.get(regionId);
    if (!set) { set = new Set(); this.subs.set(regionId, set); }
    set.add(connId);
  }

  removeSubscriber(regionId: string, connId: string): void {
    const set = this.subs.get(regionId);
    if (!set) return;
    set.delete(connId);
    if (!set.size) this.subs.delete(regionId);
  }

  hasSubscribers(regionId: string): boolean {
    return (this.subs.get(regionId)?.size ?? 0) > 0;
  }

  /** Apply a just-committed order on the live runner without waiting for its poll. */
  async applyNow(regionId: string): Promise<void> {
    const entry = this.entries.get(regionId);
    if (entry?.runner.isRunning) await entry.runner.applyNow();
  }

  /** The fence a subscriber must present on submitCommand for this region. */
  async fenceFor(regionId: string): Promise<{ workerId: string; epoch: string; tick: number } | undefined> {
    const entry = await this.entryFor(regionId, false);
    const epoch = entry?.runner.authorityEpoch;
    const tick = entry?.runner.currentGame?.tick;
    return entry && epoch && tick !== undefined ? { workerId: entry.workerId, epoch, tick } : undefined;
  }

  /**
   * Build the subscription snapshot: header + live sim state. lastAppliedSeq labels
   * exactly what the state represents; the durable tail may be ahead (COMRADE 14 §6).
   */
  async snapshotFor(regionId: string): Promise<SubscriptionSnapshot | undefined> {
    const entry = await this.entryFor(regionId);
    if (!entry) return undefined;
    const state = entry.runner.captureState();
    if (!state) return undefined;
    const region = await getRegion(regionId);
    const tail = await mmoOne<{ last_committed_seq: string }>(
      'select last_committed_seq from region where region_id = $1', [regionId]);
    const stateJson = JSON.stringify(state);
    const header: MmoSnapshotHeader = {
      protocol: MMO_PROTOCOL, type: 'snapshot',
      regionId, epoch: entry.runner.authorityEpoch ?? '0',
      lastAppliedSeq: entry.runner.appliedSeq,
      lastCommittedSeq: tail?.last_committed_seq ?? entry.runner.appliedSeq,
      tick: String(state.tick),
      rulesetVersion: MMO_RULESET_VERSION,
      engineArtifactSha256: region?.engine_artifact_sha256 ?? 'unknown',
      stateSha256: sha256(stateJson),
      state,
    };
    return { header, state };
  }

  /** Cheap observation for subscriber checksum verification. */
  async observationFor(regionId: string) {
    const entry = this.entries.get(regionId);
    if (!entry || entry.runner.isFailed) return undefined;
    const obs = entry.runner.observation();
    const epoch = entry.runner.authorityEpoch;
    return obs && epoch ? { ...obs, epoch, regionId } : undefined;
  }

  /** THU-2943 border view: a live region's game and slot lookup, read-only. */
  liveRegion(regionId: string): { game: import('@comrade/fusion').Game; slotFor(playerId: string): number | undefined } | undefined {
    const r = this.entries.get(regionId)?.runner;
    const game = r?.currentGame;
    return r && game ? { game, slotFor: (playerId: string) => r.slotForPlayer(playerId) ?? undefined } : undefined;
  }

  private seamHeld(regionId: string): boolean {
    return (this.seamHold.get(regionId) ?? 0) > Date.now();
  }

  /**
   * THU-2943 seam combat pass. For every live region and each live neighbour
   * across a seam, plan the shots the neighbour's units fire at this region's
   * units and journal them on THIS region, the only authority over its own
   * entities. While a watched region has armed units at a seam, the region
   * across it is woken and held awake so the fight is two-sided.
   */
  async seamCombatPass(): Promise<number> {
    let total = 0;
    const holdUntil = Date.now() + SEAM_HOLD_MS;
    for (const [regionId, entry] of [...this.entries]) {
      const runner = entry.runner;
      if (!runner.currentGame || !runner.isRunning || runner.isFailed) continue;
      const byEdge = await neighbours(regionId);
      for (const edge of SEAM_EDGES) {
        const nId = byEdge[edge];
        if (!nId) continue;
        const here = this.liveRegion(regionId);
        if (!here) break;
        if (this.hasSubscribers(regionId) && armedAtEdge(here.game, edge)) {
          this.seamHold.set(nId, holdUntil);
          if (!this.liveRegion(nId)) { void this.ensure(nId).catch(() => undefined); continue; }
        }
        const there = this.liveRegion(nId);
        if (!there) continue;
        const key = `${nId}>${regionId}`;
        let memory = this.seamLastFire.get(key);
        if (!memory) { memory = new Map(); this.seamLastFire.set(key, memory); }
        const shots = planSeamFire(here, there, edge, memory);
        if (!shots.length) continue;
        try {
          if (await runner.journalSeamFire(shots)) {
            total += shots.length;
            this.seamHold.set(regionId, holdUntil);
            this.seamHold.set(nId, holdUntil);
          }
        } catch (error) {
          this.log('seam-fire-error', { regionId, neighbour: nId, error: String(error).slice(0, 300) });
        }
      }
    }
    return total;
  }

  /** The player's current sim slot in a live region (settlement can follow subscribe). */
  liveSlotFor(regionId: string, playerId: string): number | null {
    return this.entries.get(regionId)?.runner.slotForPlayer(playerId) ?? null;
  }

  /** All live runners (ops/diagnostics). */
  regions(): { regionId: string; tick?: number; failed: boolean; awake: boolean }[] {
    return [...this.entries.entries()].map(([regionId, e]) => ({
      regionId, tick: e.runner.currentGame?.tick, failed: e.runner.isFailed,
      awake: e.runner.isRunning,
    }));
  }

  /**
   * PW22 wake poller: quiescent regions have no runner to claim their due jobs, so
   * the service scans for scheduled work inside the look-ahead window and ensures
   * those regions awake. Logins and commands wake through ensure() directly.
   * THU-2943: likewise a region with units released towards it — only a live
   * runner lands them, and nobody need be watching the far side of a frontier.
   */
  start(): void {
    if (this.wakeTimer) return;
    this.wakeTimer = setInterval(() => {
      void mmoQuery<{ region_id: string }>(
        `select distinct j.region_id from scheduled_job j
           join region r on r.region_id = j.region_id
          where j.state = 'pending' and r.lifecycle = 'quiescent'
            and j.due_at_ms <= $1
         union
         select distinct t.dest_region_id from region_transfer t
           join region r on r.region_id = t.dest_region_id
          where t.state = 'SOURCE_RELEASED' and r.lifecycle <> 'failed'`,
        [Date.now() + PERSISTENT_RULES_V1.hibernateInboundLookaheadMs])
        .then(rows => {
          for (const row of rows) void this.ensure(row.region_id).catch(() => undefined);
        })
        .catch(() => undefined);
    }, this.wakePollMs);
    this.wakeTimer.unref?.();
    this.seamTimer = setInterval(() => {
      if (this.seamBusy) return;
      this.seamBusy = true;
      void this.seamCombatPass().catch(() => undefined).finally(() => { this.seamBusy = false; });
    }, SEAM_PASS_MS);
    this.seamTimer.unref?.();
  }

  stop(): void {
    if (this.wakeTimer) clearInterval(this.wakeTimer);
    this.wakeTimer = undefined;
    if (this.seamTimer) clearInterval(this.seamTimer);
    this.seamTimer = undefined;
  }

  /** Find or provision the durable player row for an authenticated identity. */
  async playerFor(identity: RegionIdentity, worldId: string) {
    // COMRADE 18 PW09: guests cannot own a persistent base. The gateway rejects
    // them earlier; this is the durable-layer guard so no path can provision one.
    // Auth-disabled dev deployments treat the guest cookie as the only identity.
    if (identity.kind === 'guest' && authEnabled() && mmoGuestPolicy() === 'disabled') {
      throw new MmoStoreError('GUEST_NOT_ALLOWED', 'Persistent worlds require a registered account');
    }
    let player = await mmoOne<{ player_id: string; display_name: string }>(
      'select player_id, display_name from player where account_id = $1', [identity.accountId]);
    if (!player) {
      const created = await createPlayer({ accountId: identity.accountId, displayName: identity.displayName });
      player = { player_id: created.player_id, display_name: created.display_name };
      // PW26: capture sign-up signals once, at durable-player creation.
      await recordSignupSignal({
        playerId: player.player_id, accountId: identity.accountId, kind: identity.kind,
        ipHash: identity.signup?.ipHash, userAgent: identity.signup?.userAgent,
      }).catch(() => undefined);
    }
    await joinWorld(worldId, player.player_id);
    return player;
  }

  /**
   * PW10: a presence transition can arm, pause or end earned shields. Poke the
   * protection evaluator in every region where this player has a live compound
   * or an open protection record; quiescent regions wake through the job poller.
   */
  async notifyPresence(playerId: string): Promise<void> {
    const regions = await protectionRegionsForPlayer(playerId).catch(() => [] as string[]);
    const now = Date.now();
    const graceMs = this.opts.rules?.offlineAfterMs ?? PERSISTENT_RULES_V1.offlineAfterMs;
    for (const regionId of regions) {
      // Now: pause an active shield on login. At grace expiry: activate an armed
      // selection once the owner is truly offline (the immediate poke still sees
      // the grace window as online and correctly does nothing).
      await pokeProtectionEval(regionId, now);
      await pokeProtectionEval(regionId, now + graceMs);
      // PW12: a returning player may need a recovery grant, milestone check or
      // attack-end — poke the recovery evaluator in the same regions.
      await pokeRecoveryEval(regionId, now);
    }
    // A wiped player has no compound, so protectionRegionsForPlayer misses
    // their settlement region — poke it explicitly so a returning evacuee is
    // granted the recovery MCV promptly.
    const settlement = await getSettlement(playerId).catch(() => null);
    if (settlement && !regions.includes(settlement.region_id)) {
      await pokeRecoveryEval(settlement.region_id, now);
    }
  }

  /** Region row for gateway validation (exists? which world?). */
  async regionInfo(regionId: string): Promise<RegionRow | undefined> {
    return getRegion(regionId);
  }

  /** Stop every runner (service shutdown). */
  async stopAll(): Promise<void> {
    await Promise.all([...this.entries.values()].map(e => e.runner.stop().catch(() => undefined)));
    this.entries.clear();
  }
}
