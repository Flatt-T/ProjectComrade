// PW31 (THU-2442): the persistent client's tick-ordered effect buffer. Remote
// commands must apply at their original simulated tick in journal order,
// deduplicated by effect identity; a delayed checksum must still be compared
// from per-tick history, and any unrecoverable divergence requests exactly one
// resnapshot (debounced).
import { describe, expect, it, vi } from 'vitest';
import { Game, TICKS_PER_SECOND, type Command, type GameSetup } from '../../packages/fusion/src/index';
import { CLASSIC_PACKS } from '../../packages/fusion/src/index';
import { MmoConnection, PersistentSession } from '../../apps/web/src/mmo.js';

const PACK = CLASSIC_PACKS[0];
const STEP_MS = 1000 / TICKS_PER_SECOND;

function setup(): GameSetup {
  return {
    pack: PACK, mapId: PACK.maps[0].id, seed: 47, persistent: true,
    mmo: {
      structureHpMultiplier: 1, supplyCap: 0,
      upkeepPerPointPerMinute: 0, maxCompounds: 0,
      shieldRadiusCells: 4,
    },
    players: [{ name: 'P0', faction: PACK.factions[0].id, ai: false }],
  };
}

function fakeConn() {
  const sent: unknown[] = [];
  const listeners: ((m: unknown) => void)[] = [];
  const conn = {
    command: (a: unknown) => { sent.push(a); return `cmd-${sent.length}`; },
    on: (l: (m: unknown) => void) => { listeners.push(l); return () => undefined; },
    close: () => undefined,
  } as unknown as MmoConnection;
  const emit = (m: unknown) => listeners.forEach(l => l(m));
  return { conn, sent, emit };
}

function sessionFor(g: Game) {
  const { conn, sent, emit } = fakeConn();
  const s = new PersistentSession(g, 0, conn, 'region-test');
  const resync = vi.fn();
  s.onNeedResync = resync;
  return { s, resync, sent, emit };
}

function steps(s: PersistentSession, n: number) {
  for (let i = 0; i < n; i++) s.update(STEP_MS + 1);
}

describe('persistent WebSocket reconnect', () => {
  it('requests a fresh authority epoch and stops reconnecting after shutdown', () => {
    const sockets: TestSocket[] = [];
    class TestSocket {
      static OPEN = 1;
      readyState = 0;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (event: { data: string }) => void;
      send = vi.fn();
      constructor() { sockets.push(this); }
      open() { this.readyState = TestSocket.OPEN; this.onopen?.(); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', TestSocket);
    const conn = new MmoConnection({}, 'ws://beta.example.invalid/mmo');
    try {
      conn.subscribe('fixture-region');
      const [first] = sockets;
      first.open();
      first.onmessage?.({ data: JSON.stringify({ type: 'snapshot', epoch: '8', lastAppliedSeq: '37' }) });
      first.close();

      vi.advanceTimersByTime(2000);
      const second = sockets[1];
      second.open();
      expect(JSON.parse(second.send.mock.calls[0][0])).toMatchObject({
        type: 'subscribe', regionId: 'fixture-region', seenEpoch: '0', lastSeenEventSeq: '37',
      });
      second.close();
      conn.close();
      vi.advanceTimersByTime(2000);
      expect(sockets).toHaveLength(2);
    } finally {
      conn.close();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('refused subscribe retry (beta blank map)', () => {
  it('retries a refused subscribe with backoff until a snapshot arrives, and reports permanent refusals', () => {
    const sockets: { send: ReturnType<typeof vi.fn>; onmessage?: (e: { data: string }) => void; open(): void }[] = [];
    class TestSocket {
      static OPEN = 1;
      readyState = 0;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (event: { data: string }) => void;
      send = vi.fn();
      constructor() { sockets.push(this); }
      open() { this.readyState = TestSocket.OPEN; this.onopen?.(); }
      close() { this.readyState = 3; this.onclose?.(); }
    }
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', TestSocket);
    const errors: string[] = [];
    const retries: number[] = [];
    const conn = new MmoConnection({ onError: c => errors.push(c), onRetry: (_c, ms) => retries.push(ms) }, 'ws://beta.example.invalid/mmo');
    try {
      const [ws] = sockets;
      ws.open();
      conn.subscribe('fixture-region');
      const subscribes = () => ws.send.mock.calls.map(c => JSON.parse(c[0])).filter(m => m.type === 'subscribe').length;
      expect(subscribes()).toBe(1);
      const refuse = (code: string) => ws.onmessage?.({ data: JSON.stringify({ type: 'error', code, message: 'x' }) });

      refuse('LEASE_HELD');
      vi.advanceTimersByTime(1999);
      expect(subscribes()).toBe(1);
      vi.advanceTimersByTime(1);
      expect(subscribes()).toBe(2);
      refuse('REGION_UNAVAILABLE');
      vi.advanceTimersByTime(4000);
      expect(subscribes()).toBe(3);
      expect(retries).toEqual([2000, 4000]);
      expect(errors).toEqual([]);

      // A snapshot ends the retry loop; later errors are ordinary errors.
      ws.onmessage?.({ data: JSON.stringify({ type: 'snapshot', epoch: '3', lastAppliedSeq: '9' }) });
      refuse('INTERNAL');
      vi.advanceTimersByTime(30_000);
      expect(subscribes()).toBe(3);
      expect(errors).toEqual(['INTERNAL']);

      // A refusal that waiting cannot fix is surfaced, not retried.
      conn.subscribe('fixture-region');
      refuse('NO_REGION');
      vi.advanceTimersByTime(30_000);
      expect(subscribes()).toBe(4);
      expect(errors).toEqual(['INTERNAL', 'NO_REGION']);
    } finally {
      conn.close();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('PW31 tick-ordered remote effects', () => {
  it('applies effects at their original tick in journal order', () => {
    const g = new Game(setup());
    const unit = g.spawnUnit('minigunner', 0, g.map.w * 10 + 10);
    const { s } = sessionFor(g);

    // Spy on the engine's enqueue to observe the exact scheduled ticks.
    const enqueued: number[] = [];
    const orig = g.enqueue.bind(g);
    g.enqueue = (slot: number, cmd: Command, atTick?: number) => {
      enqueued.push(atTick ?? g.tick + 1);
      orig(slot, cmd, atTick);
    };

    const t0 = g.tick;
    const moveA: Command = { t: 'move', ids: [unit.id], x: 20, y: 20 };
    const moveB: Command = { t: 'move', ids: [unit.id], x: 40, y: 40 };
    // Arrive out of order: the later-tick effect lands first.
    s.applyRemote(t0 + 6, 0, moveB, 'k-b');
    s.applyRemote(t0 + 3, 0, moveA, 'k-a');

    steps(s, 3); // reach t0+3: moveA applies here
    expect(enqueued).toEqual([t0 + 3]);
    steps(s, 3); // reach t0+6: moveB applies here
    expect(enqueued).toEqual([t0 + 3, t0 + 6]);
  });

  it('deduplicates effects by identity but keeps same-sequence distinct effects', () => {
    const g = new Game(setup());
    const u1 = g.spawnUnit('minigunner', 0, g.map.w * 10 + 10);
    const u2 = g.spawnUnit('minigunner', 0, g.map.w * 10 + 12);
    const { s } = sessionFor(g);
    const enqueued: number[] = [];
    const orig = g.enqueue.bind(g);
    g.enqueue = (slot: number, cmd: Command, atTick?: number) => {
      enqueued.push(atTick ?? g.tick + 1); orig(slot, cmd, atTick);
    };

    const t0 = g.tick;
    const cmd: Command = { t: 'stop', ids: [u1.id] };
    s.applyRemote(t0 + 2, 0, cmd, 'seq-1:fx-a');
    s.applyRemote(t0 + 2, 0, cmd, 'seq-1:fx-a'); // exact duplicate — dropped
    s.applyRemote(t0 + 2, 0, { t: 'stop', ids: [u2.id] }, 'seq-1:fx-b'); // same seq, different effect
    steps(s, 2);
    expect(enqueued).toEqual([t0 + 2, t0 + 2]);
  });

  it('requests one debounced resnapshot for a late or diverged effect', () => {
    const g = new Game(setup());
    const unit = g.spawnUnit('minigunner', 0, g.map.w * 10 + 10);
    const { s, resync } = sessionFor(g);

    // Effect whose tick already passed — cannot be applied faithfully.
    s.applyRemote(g.tick - 1, 0, { t: 'stop', ids: [unit.id] }, 'late');
    expect(resync).toHaveBeenCalledTimes(1);
    s.applyRemote(g.tick - 2, 0, { t: 'stop', ids: [unit.id] }, 'late2');
    expect(resync).toHaveBeenCalledTimes(1); // debounced
  });

  it('compares delayed checksums from per-tick history', () => {
    const g = new Game(setup());
    const { s, resync } = sessionFor(g);
    steps(s, 10);
    const pastTick = g.tick - 5;
    // The checksum the server recorded for that tick: read it back honestly.
    const honest = (s as unknown as { checksumHist: Map<number, number> }).checksumHist.get(pastTick)!;
    s.observeChecksum(pastTick, honest, 'e1', performance.now());
    expect(resync).not.toHaveBeenCalled();
    s.observeChecksum(pastTick, honest ^ 0xffff, 'e1', performance.now());
    expect(resync).toHaveBeenCalledTimes(1);
  });

  it('trails the authoritative tick by the render delay once anchored', () => {
    const g = new Game(setup());
    const { s } = sessionFor(g);
    // Anchor far ahead: the estimate horizon caps how far the client may step.
    s.noteServerTick(g.tick + 100, performance.now(), 'e1');
    for (let i = 0; i < 40; i++) s.update(STEP_MS + 1);
    // horizon ≈ (tick+100+elapsed) - 10 → ~90 ticks of headroom; 40 steps all ran.
    expect(g.tick).toBeGreaterThanOrEqual(40);
    // Now anchor only just ahead of the render delay: stepping must stall.
    const stalled = g.tick;
    s.noteServerTick(stalled + 5, performance.now(), 'e1');
    for (let i = 0; i < 30; i++) s.update(STEP_MS + 1);
    expect(g.tick).toBeLessThanOrEqual(stalled + 5);
    expect(g.tick - stalled).toBeLessThanOrEqual(6);
  });

  it('trails only 1 tick on a good connection, so an order shows within 2 ticks', () => {
    const g = new Game(setup());
    const { s } = sessionFor(g);
    s.noteServerTick(g.tick + 20, performance.now(), 'e1');
    for (let i = 0; i < 60; i++) s.update(STEP_MS + 1);
    const server = 20; // the anchor; a few ms elapsed at most
    expect(g.tick).toBeGreaterThanOrEqual(server - 1);
    expect(g.tick).toBeLessThanOrEqual(server);
  });

  it('catches up when it starts behind (an old snapshot) instead of staying behind forever', () => {
    const g = new Game(setup());
    const { s } = sessionFor(g);
    // The restored snapshot is 300 ticks (20 s) older than the live server.
    s.noteServerTick(g.tick + 300, performance.now(), 'e1');
    // Ordinary frames: 25 of them is under half a second of wall time.
    for (let i = 0; i < 25; i++) s.update(STEP_MS + 1);
    expect(g.tick).toBeGreaterThanOrEqual(299);
  });

  it('holds the sim at the server tick while its own order is in flight, so the order is never late', () => {
    const g = new Game(setup());
    const unit = g.spawnUnit('minigunner', 0, g.map.w * 10 + 10);
    const { s, resync, emit } = sessionFor(g);
    s.noteServerTick(g.tick + 10, performance.now(), 'e1');
    for (let i = 0; i < 30; i++) s.update(STEP_MS + 1);
    const at = g.tick; // one behind the estimate
    s.issue({ t: 'move', ids: [unit.id], x: 20, y: 20 });
    // The server tick moves on while the order travels; the client may reach
    // the order's commit tick but not pass it.
    s.noteServerTick(at + 6, performance.now(), 'e1');
    for (let i = 0; i < 20; i++) s.update(STEP_MS + 1);
    expect(g.tick).toBeLessThanOrEqual(at + 1);
    // The order lands one tick after the server tick it committed on.
    s.applyRemote(at + 2, 0, { t: 'move', ids: [unit.id], x: 20, y: 20 }, 'own-1');
    emit({ type: 'commandResult', commandId: 'cmd-1', status: 'applied' });
    for (let i = 0; i < 20; i++) s.update(STEP_MS + 1);
    expect(g.tick).toBeGreaterThan(at + 2);
    expect(resync).not.toHaveBeenCalled();
  });

  it('widens the trail when effects arrive with no room left, instead of resyncing again', () => {
    const g = new Game(setup());
    const { s, resync } = sessionFor(g);
    s.noteServerTick(g.tick + 20, performance.now(), 'e1');
    for (let i = 0; i < 60; i++) s.update(STEP_MS + 1);
    const before = g.tick;
    // An effect due on the very next tick: margin 1 → back off one tick.
    s.applyRemote(g.tick + 1, 0, { t: 'stop', ids: [] } as Command, 'k1');
    s.noteServerTick(before + 2, performance.now(), 'e1');
    for (let i = 0; i < 10; i++) s.update(STEP_MS + 1);
    // Trail now 2 (base 1 + 1): the client holds 2 behind the server estimate.
    expect(g.tick).toBeLessThanOrEqual(before + 2 - 2 + 1);
    expect(resync).not.toHaveBeenCalled();
  });
});
