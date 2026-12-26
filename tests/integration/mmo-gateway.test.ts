// PW08 integration tests: the /mmo WebSocket gateway against REAL PostgreSQL, a REAL
// RegionRunner and REAL WebSocket clients. Covers guest identity provisioning,
// welcome+snapshot delivery, the ordered sim-command stream, command results,
// authoritative observations, stale-epoch rejection and reconnect resubscribe.
// Requires MMO_TEST_DATABASE_URL (disposable database).
import { createServer, type Server } from 'node:http';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { connect as netConnect, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  closeMmoDatabase, mmoOne, mmoQuery, resetMmoDatabase,
} from '../../apps/service/src/mmo/db.js';
import { createRegion, releaseRegionLease } from '../../apps/service/src/mmo/store.js';
import { submitCommand } from '../../apps/service/src/mmo/commands.js';
import * as accounts from '../../apps/service/src/accounts.js';
import * as cognito from '../../apps/service/src/cognito.js';
import * as config from '../../apps/service/src/config.js';
import { encodeSessionCookie, SESSION_COOKIE } from '../../apps/service/src/auth.js';
import { MmoGateway } from '../../apps/service/src/mmo/gateway.js';
import { RegionService } from '../../apps/service/src/mmo/regions.js';
import { seedFixtureWorld, type FixtureWorld } from '../../apps/service/src/mmo/fixture.js';
import { journalTail } from '../../apps/service/src/mmo/commands.js';
import { MMO_PROTOCOL, type MmoServerMessage } from '../../packages/contracts/src/index.js';

const DB_URL = process.env.MMO_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

const TICK_MS = 5;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 8000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(stepMs);
  }
  throw new Error('waitFor timed out');
}

function guestCookie(): string {
  const id = randomBytes(12).toString('base64url');
  const mac = createHmac('sha256', process.env.COMRADE_GUEST_SECRET!)
    .update(id).digest('base64url').slice(0, 24);
  return `cmrd_guest=${id}.${mac}`;
}

interface Client {
  ws: WebSocket;
  messages: MmoServerMessage[];
  send(payload: object): void;
  close(): void;
}

async function connect(port: number, cookie = guestCookie()): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/mmo`, {
    headers: { cookie },
  });
  const messages: MmoServerMessage[] = [];
  ws.on('message', data => {
    try { messages.push(JSON.parse(data.toString()) as MmoServerMessage); } catch { /* ignore */ }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return {
    ws, messages,
    send: payload => ws.send(JSON.stringify({ protocol: MMO_PROTOCOL, ...payload })),
    close: () => ws.close(),
  };
}

const ofType = <T extends MmoServerMessage['type']>(messages: MmoServerMessage[], type: T) =>
  messages.filter(m => m.type === type) as Extract<MmoServerMessage, { type: T }>[];

describeDb('mmo gateway (real PostgreSQL + real WebSocket)', () => {
  let fx: FixtureWorld;
  let service: RegionService;
  let gateway: MmoGateway;
  let server: Server;
  let port: number;

  beforeAll(async () => {
    process.env.COMRADE_GUEST_SECRET = 'mmo-gateway-test-secret';
    process.env.MMO_DATABASE_URL = DB_URL;
    await resetMmoDatabase();
    fx = await seedFixtureWorld({ leaseMs: 300_000 });
    // The service owns its own runner worker id — release the fixture lease so it can
    // take the fence (the runner then renews it itself).
    await releaseRegionLease(fx.regionId, fx.workerId);

    service = new RegionService({
      runner: { tickMs: TICK_MS, pollMs: 20, leaseMs: 60_000, log: () => undefined },
      log: () => undefined,
    });
    gateway = new MmoGateway(service);
    gateway.start();
    server = createServer();
    server.on('upgrade', (req, socket, head) => {
      if (req.url?.startsWith('/mmo')) gateway.handleUpgrade(req, socket, head);
      else socket.destroy();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  }, 30_000);

  afterAll(async () => {
    await gateway.stop();
    await new Promise(resolve => server.close(resolve));
    await service.stopAll();
    await closeMmoDatabase();
  });

  it('welcomes a guest, provisions a durable player and streams snapshot + observations', async () => {
    const client = await connect(port);
    try {
      client.send({ type: 'subscribe', regionId: fx.regionId, seenEpoch: '0', lastSeenEventSeq: '0' });
      await waitFor(() => ofType(client.messages, 'snapshot').length === 1);

      const welcomes = ofType(client.messages, 'welcome');
      expect(welcomes).toHaveLength(1);
      const welcome = welcomes[0];
      expect(welcome.playerId).toMatch(/^[0-9a-f-]{36}$/);
      expect(welcome.config.protocol).toBe(MMO_PROTOCOL);
      expect(welcome.config.capabilities.notifications).toBe(true);
      expect(welcome.config.decisions.paid_tiers).toBe('open');

      const snap = ofType(client.messages, 'snapshot')[0];
      expect(snap.regionId).toBe(fx.regionId);
      expect(BigInt(snap.lastAppliedSeq)).toBeGreaterThanOrEqual(0n);
      const state = snap.state as { v: number; seed: number; snapshot: string; bindings: [string, number][]; tick: number };
      expect(state.v).toBe(1);
      expect(typeof state.snapshot).toBe('string');
      expect(state.snapshot.length).toBeGreaterThan(100);
      expect(state.tick).toBeGreaterThanOrEqual(0);

      // The durable player row was provisioned and joined to the world.
      const player = await mmoOne<{ player_id: string }>(
        'select player_id from player where player_id = $1', [welcome.playerId]);
      expect(player?.player_id).toBe(welcome.playerId);

      // Authoritative observations flow to subscribers for checksum verification.
      await waitFor(() => ofType(client.messages, 'observation').length > 0, 10_000);
      const obs = ofType(client.messages, 'observation')[0];
      expect(obs.regionId).toBe(fx.regionId);
      expect(typeof obs.checksum).toBe('number');

      // Live subscribers are registered for the quiescence check — a connected
      // newcomer has no settlement row, so the durable presence join alone
      // would hibernate the region out from under them.
      expect(service.hasSubscribers(fx.regionId)).toBe(true);
    } finally {
      client.close();
    }
    await waitFor(() => !service.hasSubscribers(fx.regionId), 5_000);
  });

  it('waits for the registered identity before handling the subscription sent on socket open', async () => {
    const accountId = randomUUID();
    let finishRefresh = () => {};
    const refreshGate = new Promise<void>(resolve => { finishRefresh = resolve; });
    const mocks = [
      vi.spyOn(config, 'authEnabled').mockReturnValue(true),
      vi.spyOn(cognito, 'refresh').mockImplementation(async () => {
        await refreshGate;
        return { accessToken: 'fixture-access', idToken: 'fixture-id', expiresIn: 3600 };
      }),
      vi.spyOn(cognito, 'getUser').mockResolvedValue({ sub: 'fixture-sub', email: 'fixture@example.invalid', emailVerified: true }),
      vi.spyOn(accounts, 'accountBySub').mockResolvedValue({
        id: accountId, display_name: 'Registered Fixture', handle: 'registered-fixture',
      } as NonNullable<Awaited<ReturnType<typeof accounts.accountBySub>>>),
    ];
    let client: Client | undefined;
    try {
      client = await connect(port, `${SESSION_COOKIE}=${encodeSessionCookie('fixture-refresh')}`);
      const opened = client;
      opened.send({ type: 'subscribe', regionId: fx.regionId, seenEpoch: '0', lastSeenEventSeq: '0' });
      await sleep(50);
      expect(ofType(opened.messages, 'error')).toEqual([]);
      finishRefresh();
      await waitFor(() => ofType(opened.messages, 'snapshot').length === 1);
      const [welcome] = ofType(opened.messages, 'welcome');
      expect(await mmoOne('select account_id from player where player_id = $1', [welcome.playerId]))
        .toEqual({ account_id: accountId });
    } finally {
      finishRefresh();
      client?.close();
      for (const mock of mocks) mock.mockRestore();
    }
    await waitFor(() => !service.hasSubscribers(fx.regionId), 5_000);
  });

  it('streams resolved sim commands and applied results to subscribers in order', async () => {
    const client = await connect(port);
    try {
      client.send({ type: 'subscribe', regionId: fx.regionId, seenEpoch: '0', lastSeenEventSeq: '0' });
      await waitFor(() => ofType(client.messages, 'snapshot').length === 1);
      const fence = await service.fenceFor(fx.regionId);
      expect(fence).toBeTruthy();
      const tail = await journalTail(fx.regionId);
      const tick = tail ? BigInt(tail.tick) : 0n;

      // A journaled command from a fixture player resolves through the runner and its
      // sim intent fans out to every subscriber as an ordered mmo.sim event.
      const commandId = randomUUID();
      const res = await submitCommand({
        playerId: fx.players[0].playerId,
        rawMessage: {
          protocol: MMO_PROTOCOL, type: 'command', commandId, regionId: fx.regionId,
          seenEpoch: fence!.epoch, lastSeenEventSeq: '0',
          action: { t: 'rally', x: 7, y: 8 },
        },
        fence: fence!, tick,
      });
      expect(res.status).toBe('committed');

      // PW32: the sim intent is region-public, but the applied commandResult is
      // private to the issuing player — this unrelated subscriber must never see it.
      await waitFor(() =>
        ofType(client.messages, 'event').some(e => e.eventKind === 'sim'),
      10_000);
      await sleep(500); // allow the receipt's outbox row to dispatch before asserting absence
      expect(ofType(client.messages, 'commandResult')
        .some(r => r.commandId === commandId)).toBe(false);

      const simEvents = ofType(client.messages, 'event').filter(e => e.eventKind === 'sim');
      const ours = simEvents.find(e =>
        (e.payload as { command?: { t?: string } }).command?.t === 'rally');
      expect(ours).toBeTruthy();
      const payload = ours!.payload as { atTick: number; slot: number; command: { t: string; x?: number; y?: number } };
      expect(payload.command.t).toBe('rally');
      expect(payload.command.x).toBe(7);
      expect(payload.command.y).toBe(8);
      expect(payload.slot).toBe(0);
    } finally {
      client.close();
    }
  });

  it('rejects commands from players with no sim slot and stale epochs', async () => {
    const client = await connect(port);
    try {
      // Stale epoch on subscribe is refused before any snapshot is sent.
      client.send({ type: 'subscribe', regionId: fx.regionId, seenEpoch: '987654', lastSeenEventSeq: '0' });
      await waitFor(() => ofType(client.messages, 'error').some(e => e.code === 'STALE_EPOCH'));

      // A fresh subscribe provisions the guest player — who is not in the sim roster —
      // so their command is journaled, applied and rejected authoritatively.
      client.send({ type: 'subscribe', regionId: fx.regionId, seenEpoch: '0', lastSeenEventSeq: '0' });
      await waitFor(() => ofType(client.messages, 'snapshot').length === 1);

      const commandId = randomUUID();
      client.send({
        type: 'command', commandId, regionId: fx.regionId,
        seenEpoch: ofType(client.messages, 'snapshot')[0].epoch,
        lastSeenEventSeq: '0',
        action: { t: 'rally', x: 1, y: 2 },
      });
      await waitFor(() =>
        ofType(client.messages, 'commandResult').some(r => r.commandId === commandId && r.status === 'applied'),
        10_000);
      const result = ofType(client.messages, 'commandResult')
        .find(r => r.commandId === commandId && r.status === 'applied');
      expect(JSON.stringify(result?.result)).toContain('UNKNOWN_PLAYER');
    } finally {
      client.close();
    }
  });

  it('turns an order round (socket in, journal, apply, result out) without waiting for a poll', async () => {
    const client = await connect(port);
    try {
      client.send({ type: 'subscribe', regionId: fx.regionId, seenEpoch: '0', lastSeenEventSeq: '0' });
      await waitFor(() => ofType(client.messages, 'snapshot').length === 1);
      const epoch = ofType(client.messages, 'snapshot')[0].epoch;
      const times: number[] = [];
      for (let i = 0; i < 8; i++) {
        const commandId = randomUUID();
        const t0 = performance.now();
        client.send({ type: 'command', commandId, regionId: fx.regionId, seenEpoch: epoch, lastSeenEventSeq: '0', action: { t: 'rally', x: 1 + i, y: 2 } });
        await waitFor(() => ofType(client.messages, 'commandResult').some(r => r.commandId === commandId && r.status === 'applied'), 10_000, 1);
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      const median = times[times.length >> 1];
      console.log(`order round trip ms: median ${median.toFixed(1)}, all ${times.map(t => t.toFixed(0)).join(' ')}`);
      // The runner poll and outbox pass are each 250 ms: the fast path must beat both.
      expect(median).toBeLessThan(150);
    } finally {
      client.close();
    }
  });

  it('reconnects with a fresh snapshot and keeps the same durable player', async () => {
    const cookie = guestCookie();
    const first = await connect(port, cookie);
    first.send({ type: 'subscribe', regionId: fx.regionId, seenEpoch: '0', lastSeenEventSeq: '0' });
    await waitFor(() =>
      ofType(first.messages, 'welcome').length === 1 && ofType(first.messages, 'snapshot').length === 1);
    const playerId = ofType(first.messages, 'welcome')[0].playerId;
    const firstEpoch = ofType(first.messages, 'snapshot')[0].epoch;
    first.close();
    await sleep(50);

    // The same signed guest cookie re-identifies to the same durable player; the
    // resubscribe carries the last seen epoch and gets a fresh authoritative snapshot.
    const second = await connect(port, cookie);
    try {
      second.send({
        type: 'subscribe', regionId: fx.regionId,
        seenEpoch: firstEpoch, lastSeenEventSeq: '0',
      });
      await waitFor(() => ofType(second.messages, 'snapshot').length === 1);
      const welcome = ofType(second.messages, 'welcome')[0];
      expect(welcome.playerId).toBe(playerId);
      const snap = ofType(second.messages, 'snapshot')[0];
      expect(snap.regionId).toBe(fx.regionId);
      expect((snap.state as { snapshot: string }).snapshot.length).toBeGreaterThan(100);
    } finally {
      second.close();
    }
  });

  it('single-flights concurrent ensure() calls so a subscribe burst cannot orphan the lease', async () => {
    // A second region with no owner: every concurrent ensure() used to race
    // acquireRegionLease, and a loser's entries.delete could orphan the winner.
    const regionId = randomUUID();
    await createRegion({
      regionId, worldId: fx.worldId, label: 'burst-region', seed: { fixture: true },
      rulesetVersion: MMO_PROTOCOL, engineArtifactSha256: 'fixture-engine-sha',
    });
    await mmoQuery(
      `update region set seed = seed || $2::jsonb, lifecycle = 'active' where region_id = $1`,
      [regionId, JSON.stringify({
        sim: {
          packId: 'td', mapId: 'td-tiberium-gardens', seed: 12345,
          players: fx.players.map(p => ({ playerId: p.playerId, name: p.displayName, faction: 'gdi' })),
        },
      })]);

    const runners = await Promise.all(Array.from({ length: 12 }, () => service.ensure(regionId)));
    expect(runners.every(r => r !== undefined)).toBe(true);
    expect(new Set(runners.map(r => r!.constructor)).size).toBe(1);
    // All callers resolved to the same live runner entry.
    const fence = await service.fenceFor(regionId);
    expect(fence).toBeDefined();
    const row = await mmoOne<{ owner_worker_id: string; lifecycle: string }>(
      'select owner_worker_id, lifecycle from region where region_id = $1', [regionId]);
    expect(row?.lifecycle).toBe('active');
    expect(row?.owner_worker_id).toBe(fence!.workerId);
  }, 30_000);

  it('pings live sockets and reaps peers that stop ponging', async () => {
    // A dead client must not hold its slot forever: the gateway pings on a
    // beat and terminates sockets that miss WS_DEAD_MS of pongs.
    const prevPing = process.env.MMO_WS_PING_MS;
    const prevDead = process.env.MMO_WS_DEAD_MS;
    process.env.MMO_WS_PING_MS = '1000';
    process.env.MMO_WS_DEAD_MS = '3000';
    try {
      // Healthy client: pings arrive and the socket stays open.
      const live = await connect(port);
      const sawPing = new Promise<void>(resolve => live.ws.on('ping', () => resolve()));
      await Promise.race([sawPing, sleep(6_000).then(() => { throw new Error('no ping within 6s'); })]);
      await sleep(4_500); // several beats past the dead window — still alive via auto-pong
      expect(live.ws.readyState).toBe(WebSocket.OPEN);
      live.close();

      // Dead peer: complete the WS handshake over raw TCP then never pong.
      const sock = await rawUpgrade(port, guestCookie());
      const closed = new Promise<void>(resolve => sock.once('close', () => resolve()));
      await Promise.race([
        closed,
        sleep(12_000).then(() => { throw new Error('dead socket was not reaped within 12s'); }),
      ]);
    } finally {
      if (prevPing === undefined) delete process.env.MMO_WS_PING_MS; else process.env.MMO_WS_PING_MS = prevPing;
      if (prevDead === undefined) delete process.env.MMO_WS_DEAD_MS; else process.env.MMO_WS_DEAD_MS = prevDead;
    }
  }, 30_000);
});

/** Minimal RFC6455 client: upgrade, then hold the socket without answering pings. */
function rawUpgrade(port: number, cookie: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(port, '127.0.0.1');
    const key = randomBytes(16).toString('base64');
    let upgraded = false;
    sock.on('connect', () => {
      sock.write(
        'GET /mmo HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
        `Cookie: ${cookie}\r\n\r\n`);
    });
    sock.on('data', chunk => {
      if (upgraded) return; // ignore ping frames — that is the point
      const text = chunk.toString('latin1');
      if (text.includes('101')) { upgraded = true; resolve(sock); }
    });
    sock.on('error', reject);
    setTimeout(() => { if (!upgraded) reject(new Error('raw upgrade timed out')); }, 5_000);
  });
}
