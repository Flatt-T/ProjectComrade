// MMO WebSocket gateway (PW08): the `/mmo` endpoint that connects browsers to
// authoritative regions. A subscriber gets a versioned snapshot plus the ordered
// sim-command stream; commands go through submitCommand under the region fence and
// results return on the same journal position. The whole gateway is inert unless
// MMO_DATABASE_URL is configured — classic `/ws` play is untouched.
//
// Authentication: the upgrade cookies identify the player. A valid platform session
// maps to the account; otherwise the signed guest cookie maps to a derived guest
// identity. The client never asserts its own playerId — the server injects it.
//
// Visibility: the beta client runs the same deterministic sim, so the snapshot
// necessarily contains full engine state including other players' hidden units.
// Fog of war is enforced at render time only; this exposure is documented in
// docs/persistent-world/DECISIONS.md (DEC-IMPL-9).
import { borderDecks, borderView } from './border-view.js';
import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';
import { WebSocketServer } from 'ws';
import { createHash, randomUUID } from 'node:crypto';
import {
  MMO_CAPABILITIES_MILESTONE1, MMO_DECISIONS_OPEN, MMO_PROTOCOL, MMO_RULESET_ID,
  PERSISTENT_RULES_V1, parseMmoClientMessage,
  type MmoCommandResult, type MmoNotificationKind, type MmoServerMessage, type MmoWorldConfig,
} from '@comrade/contracts';
import { mmoOne } from './db.js';
import { submitCommand } from './commands.js';
import { MmoStoreError, allianceAudience, playerConnected, playerDisconnected, playersSeen } from './store.js';
import { dispatchOutbox, type OutboxEnvelope } from './bus.js';
import { simPayloadFor, snapshotStateFor } from './grant-privacy.js';
import { identityUuid, type RegionIdentity, type RegionService } from './regions.js';
import { guestIdFromCookieHeader, parseSessionCookie } from '../auth.js';
import { authEnabled, mmoGuestPolicy, ses } from '../config.js';
import * as cognito from '../cognito.js';
import { accountById, accountBySub } from '../accounts.js';
import {
  dispatchDueNotifications, notificationSummary, playerAccountId,
  type NotificationSenders,
} from './notify.js';
import { sendWebPush } from './push.js';
import { sendSesEmail } from './ses.js';
import { log } from '../ops.js';

const OBSERVE_MS = 2_000;
const BORDER_MS = 1_000;
const DISPATCH_MS = 250;
const NOTIFY_MS = 2_000;
const MAX_SUBSCRIPTIONS = 4;
// Dead-socket reaper: without pings a silently dropped client holds its slot
// (including a capped guest seat) until TCP gives up, which can take hours.
// Read lazily so tests can shrink the intervals without a module reload.
const wsPingMs = () => Number(process.env.MMO_WS_PING_MS || 30_000);
const wsDeadMs = () => Number(process.env.MMO_WS_DEAD_MS || 75_000);

interface Sub { regionId: string; playerId: string; slot: number | null }

interface Conn {
  ws: WebSocket;
  id: string;
  identity?: RegionIdentity;
  sessionId: string;
  subs: Map<string, Sub>;
  /** Durable player ids this socket currently holds presence for (PW09). */
  present: Set<string>;
  lastPresenceSweep: number;
  messages: number;
  interval?: ReturnType<typeof setInterval>;
  /** Last protocol pong (or connect) — drives the dead-socket reaper. */
  lastPong?: number;
  beat?: number;
  /** Set when this connection holds one of the capped guest slots. */
  guestCounted?: boolean;
}

function send(ws: WebSocket, message: MmoServerMessage) {
  if (ws.readyState !== ws.OPEN) return;
  try { ws.send(JSON.stringify(message)); } catch { /* socket died mid-send */ }
}
function sendError(ws: WebSocket, code: string, message: string) {
  send(ws, { protocol: MMO_PROTOCOL, type: 'error', code, message });
}

/** Resolve the connection's durable identity from its upgrade cookies. */
export async function resolveIdentity(header: string | undefined): Promise<RegionIdentity | undefined> {
  const sessionRaw = /(?:^|;\s*)cmrd_session=([^;]+)/.exec(header ?? '')?.[1];
  if (sessionRaw && authEnabled()) {
    try {
      const parsed = parseSessionCookie(decodeURIComponent(sessionRaw));
      const tokens = await cognito.refresh(parsed.refreshToken, parsed.username);
      const user = await cognito.getUser(tokens.accessToken);
      if (user.sub) {
        const account = await accountBySub(user.sub);
        if (account) {
          return {
            accountId: account.id,
            displayName: account.display_name || account.handle || 'Commander',
            kind: 'account',
          };
        }
      }
    } catch { /* fall through to guest identity */ }
  }
  const guest = guestIdFromCookieHeader(header);
  if (guest) {
    return { accountId: identityUuid('guest', guest), displayName: `Guest-${guest.slice(0, 6)}`, kind: 'guest' };
  }
  return undefined;
}

const START_WAIT_MS = 5_000;

/** Player-readable start-up status; internal ids and numbers beyond progress stay out. */
export function describeStart(p: { phase: string; tick?: number; targetTick?: number; sinceMs: number } | undefined): string {
  if (!p) return 'The world is starting up';
  const pct = p.tick !== undefined && p.targetTick ? Math.min(99, Math.floor((p.tick / p.targetTick) * 100)) : undefined;
  return `The world is starting up: ${p.phase}${pct !== undefined ? ` (${pct}%)` : ''}`;
}

export class MmoGateway {
  private wss: WebSocketServer;
  private conns = new Set<Conn>();
  private service: RegionService;
  private observeTimer?: ReturnType<typeof setInterval>;
  private borderTimer?: ReturnType<typeof setInterval>;
  private dispatchTimer?: ReturnType<typeof setInterval>;
  private notifyTimer?: ReturnType<typeof setInterval>;
  private readonly workerId = randomUUID();
  /** Live guest connections when MMO_ALLOW_GUESTS is a numeric cap. */
  private guestConns = 0;

  constructor(service: RegionService) {
    this.service = service;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 262144 });
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
  }

  /** Upgrade handler for the main HTTP server (path '/mmo'). */
  handleUpgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) {
    this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit('connection', ws, req));
  }

  private onConnection(ws: WebSocket, req: IncomingMessage) {
    ws.on('error', () => ws.terminate());
    // PW20 admission limit: bound concurrent persistent-world sockets so a
    // connection flood cannot exhaust the runner fleet or the DB pool. The
    // default mirrors the classic /ws cap; MMO_MAX_CONNECTIONS overrides it.
    const maxConnections = Number(process.env.MMO_MAX_CONNECTIONS || 128);
    if (this.conns.size >= maxConnections) {
      log('mmo-capacity', { clients: this.conns.size, max: maxConnections });
      ws.close(1013, 'Connection capacity reached');
      return;
    }
    const conn: Conn = {
      ws, id: randomUUID().slice(0, 8), sessionId: randomUUID(),
      subs: new Map(), present: new Set(), lastPresenceSweep: 0, messages: 0,
    };
    this.conns.add(conn);
    conn.lastPong = Date.now();
    ws.on('pong', () => { conn.lastPong = Date.now(); });
    conn.interval = setInterval(() => {
      if (conn.identity) conn.messages = 0;
      // Reap sockets that stopped answering pings (dead peer, vanished tab).
      conn.beat = (conn.beat ?? 0) + 1;
      if (conn.beat % Math.max(1, Math.round(wsPingMs() / 1000)) === 0) {
        if (Date.now() - (conn.lastPong ?? 0) > wsDeadMs()) { ws.terminate(); return; }
        try { ws.ping(); } catch { ws.terminate(); return; }
      }
      // Presence heartbeat (PW09): an open socket with a live sweep counts as
      // online; last_seen refreshes at most once per 5 s per connection.
      if (conn.present.size && Date.now() - conn.lastPresenceSweep >= 5_000) {
        conn.lastPresenceSweep = Date.now();
        void playersSeen([...conn.present], conn.lastPresenceSweep).catch(() => undefined);
      }
    }, 1000);
    log('mmo-connect', { peer: conn.id });

    const authorized = resolveIdentity(req.headers.cookie).then(identity => {
      if (ws.readyState !== ws.OPEN) return false;
      if (!identity) {
        sendError(ws, 'UNAUTHENTICATED', 'Sign in or allow guest play to enter the persistent world');
        return false;
      }
      const policy = mmoGuestPolicy();
      if (identity.kind === 'guest' && typeof policy === 'number') {
        if (this.guestConns >= policy) {
          log('mmo-guest-cap', { guests: this.guestConns, max: policy });
          sendError(ws, 'GUEST_LIMIT', 'Guest capacity reached — sign in or try again later');
          ws.close(1013, 'Guest capacity reached');
          return false;
        }
        this.guestConns++;
        conn.guestCounted = true;
      }
      conn.identity = identity;
      return true;
    }).catch(() => {
      sendError(ws, 'UNAUTHENTICATED', 'Unable to verify the persistent world session');
      return false;
    });

    ws.on('message', data => {
      // Browsers subscribe as soon as the socket opens, while Cognito is still
      // resolving a registered session. Bound the buffered messages during auth.
      const limit = conn.identity ? 30 : MAX_SUBSCRIPTIONS;
      if (++conn.messages > limit) { ws.close(1008, 'Message rate exceeded'); return; }
      void authorized.then(accept => {
        if (accept && ws.readyState === ws.OPEN) return this.onMessage(conn, data.toString());
      });
    });
    ws.on('close', () => {
      if (conn.interval) clearInterval(conn.interval);
      this.conns.delete(conn);
      if (conn.guestCounted) this.guestConns--;
      // PW09: dropping the last socket starts the offline grace period; other
      // live sockets for the same account keep the player online.
      const now = Date.now();
      for (const regionId of conn.subs.keys()) this.service.removeSubscriber(regionId, conn.id);
      for (const playerId of conn.present) {
        void playerDisconnected(playerId, now)
          .then(() => this.service.notifyPresence(playerId))
          .catch(() => undefined);
      }
      log('mmo-disconnect', { peer: conn.id, presence: conn.present.size });
    });
  }

  private async onMessage(conn: Conn, raw: string) {
    let message;
    try { message = parseMmoClientMessage(JSON.parse(raw)); }
    catch (error) { sendError(conn.ws, 'BAD_MESSAGE', String(error).slice(0, 120)); return; }
    try {
      if (message.type === 'subscribe') await this.subscribe(conn, message.regionId, message.seenEpoch);
      else if (message.type === 'command') await this.command(conn, message);
    } catch (error) {
      if (error instanceof MmoStoreError) sendError(conn.ws, error.code, error.message);
      else sendError(conn.ws, 'INTERNAL', String(error).slice(0, 160));
    }
  }

  private async subscribe(conn: Conn, regionId: string, seenEpoch: string) {
    if (!conn.identity) { sendError(conn.ws, 'UNAUTHENTICATED', 'No durable identity'); return; }
    // PW09 / COMRADE 18: guests cannot own a persistent base. When platform auth
    // is configured the derived guest identity is rejected; auth-disabled dev
    // deployments (and MMO_ALLOW_GUESTS=1) keep guest subscriptions for testing.
    if (conn.identity.kind === 'guest' && authEnabled() && mmoGuestPolicy() === 'disabled') {
      sendError(conn.ws, 'GUEST_NOT_ALLOWED', 'Persistent worlds require a registered account');
      return;
    }
    if (conn.subs.size >= MAX_SUBSCRIPTIONS && !conn.subs.has(regionId)) {
      sendError(conn.ws, 'TOO_MANY_REGIONS', 'Subscription limit reached'); return;
    }
    const region = await this.service.regionInfo(regionId);
    if (!region) { sendError(conn.ws, 'NO_REGION', 'Unknown region'); return; }

    // A region can take minutes to start (deep replay, long catch-up). Never
    // leave the player waiting on silence: after a short wait, report what the
    // region is doing; the client retries until the snapshot is ready.
    const starting = this.service.ensure(regionId);
    starting.catch(() => undefined);
    const waited = await Promise.race([starting, new Promise<'slow'>(r => setTimeout(() => r('slow'), START_WAIT_MS))]);
    if (waited === 'slow') {
      if (conn.ws.readyState === conn.ws.OPEN) sendError(conn.ws, 'REGION_STARTING', describeStart(this.service.startingProgress(regionId)));
      return;
    }
    const runner = waited;
    if (conn.ws.readyState !== conn.ws.OPEN) return;
    if (!runner || !runner.currentGame) { sendError(conn.ws, 'REGION_UNAVAILABLE', 'Region runner is not live'); return; }
    const epoch = runner.authorityEpoch ?? '0';
    if (seenEpoch !== '0' && BigInt(seenEpoch) !== BigInt(epoch)) {
      sendError(conn.ws, 'STALE_EPOCH', 'Region authority changed; resubscribe for a fresh snapshot');
      return;
    }

    const player = await this.service.playerFor(conn.identity, region.world_id);
    if (conn.ws.readyState !== conn.ws.OPEN) return;
    const slot = runner.slotForPlayer(player.player_id) ?? null;
    conn.subs.set(regionId, { regionId, playerId: player.player_id, slot });
    // A live socket is presence even before settlement: the runner's
    // quiescence check reads this set so newcomers aren't hibernated out.
    this.service.addSubscriber(regionId, conn.id);
    // PW09 presence: one authenticated socket with a live heartbeat per count.
    // Re-subscribing on the same socket does not double-count.
    if (!conn.present.has(player.player_id)) {
      conn.present.add(player.player_id);
      const now = Date.now();
      await playerConnected(player.player_id, now).catch(() => undefined);
      void this.service.notifyPresence(player.player_id).catch(() => undefined);
      conn.lastPresenceSweep = now;
    }

    const world = await mmoOne<{
      ruleset_version: number;
      capabilities: Partial<MmoWorldConfig['capabilities']>;
      decisions: Partial<MmoWorldConfig['decisions']>;
    }>('select ruleset_version, capabilities, decisions from world where world_id = $1', [region.world_id]);
    const config: MmoWorldConfig = {
      protocol: MMO_PROTOCOL, rulesetId: MMO_RULESET_ID,
      rulesetVersion: world?.ruleset_version ?? 1, profile: PERSISTENT_RULES_V1,
      capabilities: { ...MMO_CAPABILITIES_MILESTONE1, ...(world?.capabilities ?? {}) },
      decisions: { ...MMO_DECISIONS_OPEN, ...(world?.decisions ?? {}) },
    };

    const snap = await this.service.snapshotFor(regionId);
    if (!snap) { sendError(conn.ws, 'SNAPSHOT_FAILED', 'Could not capture region state'); return; }

    send(conn.ws, {
      protocol: MMO_PROTOCOL, type: 'welcome', playerId: player.player_id,
      sessionId: conn.sessionId, config, regions: [...conn.subs.keys()],
      slots: [...conn.subs.values()].map(s => s.slot),
      // PW33: the client pins this fingerprint; a later build that resolves
      // different content is detectable at handshake rather than mid-game.
      fingerprints: region.fingerprints ?? null,
    });
    // PW32: consent grants inside the engine state are scoped to their two
    // participants; everyone else receives the opaque, history-free view.
    const scoped = snapshotStateFor(snap.header.state as Parameters<typeof snapshotStateFor>[0], regionId, slot);
    send(conn.ws, scoped === snap.header.state ? snap.header
      : { ...snap.header, state: scoped, stateSha256: createHash('sha256').update(JSON.stringify(scoped)).digest('hex') });
    log('mmo-subscribe', { peer: conn.id, regionId: regionId.slice(0, 8), slot });
  }

  private async command(conn: Conn, message: {
    commandId: string; regionId: string; seenEpoch: string; action: unknown;
  }) {
    const sub = conn.subs.get(message.regionId);
    if (!sub) { sendError(conn.ws, 'NOT_SUBSCRIBED', 'Subscribe to the region before sending commands'); return; }
    let fence = await this.service.fenceFor(message.regionId);
    if (!fence) {
      // The region may have hibernated after subscribe; a live command is
      // presence, so wake it rather than failing the order.
      await this.service.ensure(message.regionId).catch(() => undefined);
      fence = await this.service.fenceFor(message.regionId);
    }
    if (!fence) { sendError(conn.ws, 'REGION_UNAVAILABLE', 'Region runner is not live'); return; }
    const result = await submitCommand({
      playerId: sub.playerId,
      rawMessage: {
        protocol: MMO_PROTOCOL, type: 'command', commandId: message.commandId,
        regionId: message.regionId, seenEpoch: message.seenEpoch,
        lastSeenEventSeq: '0', action: message.action,
      },
      fence, tick: fence.tick,
    });
    const ack: MmoCommandResult = {
      protocol: MMO_PROTOCOL, type: 'commandResult', commandId: message.commandId,
      status: 'committed_pending_application',
      regionId: message.regionId, epoch: fence.epoch,
      eventSeq: result.eventSeq ?? null, tick: result.tick ?? String(fence.tick),
    };
    send(conn.ws, ack);
    // Latency: apply the order and fan its sim effect out now, not on the next
    // runner poll and outbox pass (each up to 250 ms).
    void this.service.applyNow(message.regionId)
      .then(() => this.dispatchNow())
      .catch(error => log('mmo-apply-now-error', { error: String(error).slice(0, 200) }));
  }

  private dispatching = false;
  private dispatchAgain = false;
  /** An outbox pass right away; a request during a pass runs one more pass after it. */
  private async dispatchNow(): Promise<void> {
    if (this.dispatching) { this.dispatchAgain = true; return; }
    this.dispatching = true;
    try {
      do {
        this.dispatchAgain = false;
        await dispatchOutbox({ workerId: this.workerId, publish: env => this.publish(env), limit: 128 });
      } while (this.dispatchAgain);
    } finally {
      this.dispatching = false;
    }
  }

  /**
   * Route one delivered outbox envelope to authorized sockets (PW32).
   * Region-public simulation events fan out to every region subscriber; private
   * streams (alliance chat, command results, two-party requests) go only to the
   * durable player ids they name — evaluated at delivery time so membership or
   * ownership changes after journaling still apply.
   */
  private async publish(envelope: OutboxEnvelope) {
    const message = this.toClientMessage(envelope);
    if (!message) return; // topics not destined for browsers are acked and dropped here
    const audience = await this.audienceFor(envelope);
    const grant = message.type === 'event' && message.eventKind === 'sim'
      && (message.payload as { command?: { t?: string } }).command?.t === 'consentGrant';
    for (const conn of this.conns) {
      const sub = conn.subs.get(envelope.deliveryRegionId);
      if (!sub) continue;
      if (audience && !audience.has(sub.playerId)) continue;
      // PW32: a consent grant is a region sim effect, but its request identity
      // belongs to the two participants — observers get the opaque view.
      const out = grant && message.type === 'event'
        ? { ...message, payload: simPayloadFor(message.payload as Record<string, unknown>, envelope.regionId, this.service.liveSlotFor(envelope.regionId, sub.playerId) ?? sub.slot) }
        : message;
      try { send(conn.ws, out); } catch { conn.ws.terminate(); }
    }
  }

  /**
   * Who may receive this envelope: null means every subscriber of the region
   * (public simulation data and region chat); a Set restricts delivery to those
   * durable player ids — all of that player's authorized sessions in the region.
   */
  private async audienceFor(envelope: OutboxEnvelope): Promise<Set<string> | null> {
    const payload = envelope.payload as Record<string, unknown>;
    if (envelope.topic === 'mmo.chat') {
      if (payload.channel === 'region') return null;
      if (payload.channel !== 'alliance') return new Set();
      const allianceId = typeof payload.allianceId === 'string' ? payload.allianceId : '';
      return allianceId ? allianceAudience(allianceId) : new Set();
    }
    if (envelope.topic === 'mmo.result') {
      // Command outcomes belong to the issuing player only — never the region.
      return typeof payload.playerId === 'string' ? new Set([payload.playerId]) : new Set();
    }
    if (envelope.topic === 'mmo.private') {
      // Reserved for two-party requests (PW34 Engineer consent): explicit
      // playerId and/or recipients list; absent both, nobody receives it.
      const ids = new Set<string>();
      if (typeof payload.playerId === 'string') ids.add(payload.playerId);
      if (Array.isArray(payload.recipients)) {
        for (const r of payload.recipients) if (typeof r === 'string') ids.add(r);
      }
      return ids;
    }
    return null;
  }

  private toClientMessage(envelope: OutboxEnvelope): MmoServerMessage | null {
    const payload = envelope.payload as Record<string, unknown>;
    const epoch = String(payload.epoch ?? '0');
    if (envelope.topic === 'mmo.sim') {
      return {
        protocol: MMO_PROTOCOL, type: 'event', regionId: envelope.regionId,
        eventSeq: envelope.eventSeq, epoch, tick: String(payload.atTick ?? 0),
        eventKind: 'sim', payload,
      };
    }
    if (envelope.topic === 'mmo.chat') {
      return {
        protocol: MMO_PROTOCOL, type: 'event', regionId: envelope.regionId,
        eventSeq: envelope.eventSeq, epoch, tick: '0',
        eventKind: 'chat', payload,
      };
    }
    if (envelope.topic === 'mmo.private') {
      return {
        protocol: MMO_PROTOCOL, type: 'event', regionId: envelope.regionId,
        eventSeq: envelope.eventSeq, epoch, tick: String(payload.atTick ?? 0),
        eventKind: 'private', payload,
      };
    }
    if (envelope.topic === 'mmo.result') {
      const result: MmoCommandResult = {
        protocol: MMO_PROTOCOL, type: 'commandResult',
        commandId: String(payload.commandId ?? ''), status: 'applied',
        regionId: envelope.regionId, epoch,
        eventSeq: envelope.eventSeq, tick: payload.tick !== undefined ? String(payload.tick) : null,
        result: payload.result,
      };
      return result;
    }
    return null;
  }

  /** Push authoritative observations so clients can verify their sim checksum. */
  /** THU-2943: send each subscriber what stands just across its region's borders. */
  private borders() {
    for (const conn of this.conns) {
      for (const [regionId, sub] of conn.subs) {
        const live = (id: string) => this.service.liveRegion(id);
        void Promise.all([borderView(regionId, sub.playerId, live), borderDecks(regionId, live)]).then(([units, decks]) => {
          send(conn.ws, { protocol: MMO_PROTOCOL, type: 'borderView', regionId, units, ...(decks.length ? { decks } : {}) });
        }).catch(() => undefined);
      }
    }
  }

  private observe() {
    for (const conn of this.conns) {
      for (const regionId of conn.subs.keys()) {
        void this.service.observationFor(regionId).then(obs => {
          if (obs) send(conn.ws, {
            protocol: MMO_PROTOCOL, type: 'observation', regionId,
            epoch: obs.epoch, tick: String(obs.tick), checksum: obs.checksum,
          });
        });
      }
    }
  }

  /**
   * PW25 channel senders. Each returns an audited status; 'skipped' means the
   * channel could not apply (offline, unconfigured, no address) — never an error.
   * Email goes through SES only when COMRADE_SES_* and AWS credentials exist;
   * Web Push goes through VAPID only when COMRADE_VAPID_* is configured.
   */
  private notificationSenders(): NotificationSenders {
    return {
      inapp: async (playerId, n) => {
        const message: MmoServerMessage = {
          protocol: MMO_PROTOCOL, type: 'notification',
          notificationId: n.notification_id, kind: n.kind as MmoNotificationKind,
          payload: n.payload ?? {}, createdAt: n.created_at, regionId: n.region_id,
        };
        let sent = false;
        for (const conn of this.conns) {
          for (const sub of conn.subs.values()) {
            if (sub.playerId !== playerId) continue;
            send(conn.ws, message);
            sent = true;
          }
        }
        return sent ? { status: 'sent' as const } : { status: 'skipped' as const, detail: 'offline' };
      },
      email: async (playerId, n) => {
        if (!ses.configured()) return { status: 'skipped' as const, detail: 'email-unconfigured' };
        const accountId = await playerAccountId(playerId);
        const account = accountId ? await accountById(accountId) : undefined;
        if (!account?.email) return { status: 'skipped' as const, detail: 'no-email' };
        const summary = notificationSummary(n.kind, n.payload ?? {});
        try {
          await sendSesEmail({
            to: account.email,
            subject: `COMRADE: ${summary}`,
            text: `${summary}.\n\nSign in to COMRADE to respond.\n\n— COMRADE notifications (opt-in; manage in Settings).`,
          });
          return { status: 'sent' as const };
        } catch (error) {
          return { status: 'failed' as const, detail: error instanceof Error ? error.message : String(error) };
        }
      },
      push: async (playerId, n) => sendWebPush(playerId, n),
    };
  }

  /** Start the outbox dispatcher and observation heartbeat. Idempotent. */
  start() {
    if (this.dispatchTimer) return;
    this.dispatchTimer = setInterval(() => {
      void this.dispatchNow().catch(error => log('mmo-dispatch-error', { error: String(error).slice(0, 200) }));
    }, DISPATCH_MS);
    this.dispatchTimer.unref?.();
    this.notifyTimer = setInterval(() => {
      void dispatchDueNotifications(this.notificationSenders()).catch(
        error => log('mmo-notify-error', { error: String(error).slice(0, 200) }));
    }, NOTIFY_MS);
    this.notifyTimer.unref?.();
    this.observeTimer = setInterval(() => this.observe(), OBSERVE_MS);
    this.observeTimer.unref?.();
    this.borderTimer = setInterval(() => this.borders(), BORDER_MS);
    this.borderTimer.unref?.();
  }

  async stop() {
    if (this.dispatchTimer) clearInterval(this.dispatchTimer);
    if (this.notifyTimer) clearInterval(this.notifyTimer);
    if (this.observeTimer) clearInterval(this.observeTimer);
    if (this.borderTimer) clearInterval(this.borderTimer);
    for (const conn of this.conns) conn.ws.terminate();
    this.conns.clear();
  }
}
