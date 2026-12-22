import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { RoomCoordinator } from './rooms.js';
import { handleOps, log } from './ops.js';
import { fusionRequests } from './community.js';
import { guestIdFromCookieHeader } from './auth.js';
import { allowsWebSocketOrigin, configSummary, managedBetaMigrations, platformEnabled } from './config.js';
import { assertPlatformSchema, closeDatabase, databaseConfigured, migrate } from './db.js';
import { assertBetaDatabaseTargets } from './beta-db.js';
import { handleApi } from './http.js';
import { publicFileCandidates } from './static.js';
import { assertMmoSchema, closeMmoDatabase, mmoDatabaseConfigured, mmoMigrate } from './mmo/db.js';
import { startBridgeWorker } from './mmo/bridge/index.js';
import { RegionService } from './mmo/regions.js';
import { MmoGateway } from './mmo/gateway.js';
// Importing the API module registers every route on the table in http.ts.
import './api.js';

// COMRADE_PORT wins over PORT so dev launchers that set PORT for the web app cannot steal it.
const PORT = process.env.COMRADE_PORT || process.env.PORT || 3001;

const publicRoot = resolve(process.env.STATIC_ROOT || 'public');
const mime: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm',
  '.json': 'application/json', '.txt': 'text/plain', '.xml': 'application/xml',
  '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

const server = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ops/')) {
    if (url.pathname === '/api/fusion-requests' && req.method === 'GET') { await fusionRequests(res); return; }
    try { if (await handleApi(req, res, url)) return; } catch (error) { log('error', { where: 'api', message: String(error).slice(0, 200) }); }
    try { if (await handleOps(req, res, url)) return; } catch (error) { log('error', { where: 'ops', message: String(error).slice(0, 200) }); }
    res.writeHead(404); res.end('Not found'); return;
  }
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ status: 'ok', commit: process.env.COMRADE_COMMIT || 'development', ...configSummary() }));
  } else if (req.method === 'GET' || req.method === 'HEAD') {
    try {
      const pathname = decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname);
      let file = '';
      let body: Buffer | undefined;
      for (const rel of publicFileCandidates(pathname)) {
        const candidate = resolve(publicRoot, `.${rel}`);
        if (!candidate.startsWith(publicRoot + sep)) continue;
        try {
          body = await readFile(candidate);
          file = candidate;
          break;
        } catch { /* try the next candidate */ }
      }
      if (!body || !file) throw new Error('Not found');
      res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  } else {
    res.writeHead(405);
    res.end('Method not allowed');
  }
});

// Both WebSocket endpoints share one upgrade router: a `server`-bound ws would
// abort every upgrade that is not its own path, so /mmo must be routed before it.
const wss = new WebSocketServer({ noServer: true, maxPayload: 65536 });
const rooms = new RoomCoordinator();

// Persistent world (PW08): the /mmo endpoint exists only when MMO_DATABASE_URL is
// configured. Without it there is no gateway, no runner and no schema — classic play
// is completely untouched.
// PW30: without periodic checkpoints an awake region's restart replay grows with
// wall-clock time (a 12 h-old region was replaying ~600k ticks on boot, blocking
// the API for tens of minutes). Checkpoint every ~10 min of sim time so any
// restart replays at most that tail.
const CHECKPOINT_TICKS = Math.max(0, Number(process.env.MMO_CHECKPOINT_TICKS ?? 9000) || 0);
// Deep genesis replays (content-fingerprint-invalidated checkpoints) run for
// over an hour; a longer lease gives mid-catch-up renewals more slack against
// transient pool pressure without changing steady-state fencing semantics.
const LEASE_MS = Math.max(5_000, Number(process.env.MMO_LEASE_MS ?? 30_000) || 30_000);
const mmoService = mmoDatabaseConfigured()
  ? new RegionService({ log, runner: { checkpointEveryTicks: CHECKPOINT_TICKS, leaseMs: LEASE_MS } })
  : undefined;
const mmoGateway = mmoService ? new MmoGateway(mmoService) : undefined;
server.on('upgrade', (req, socket, head) => {
  if (!allowsWebSocketOrigin(req.headers.origin)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (pathname === '/mmo' && mmoGateway) { mmoGateway.handleUpgrade(req, socket, head); return; }
  if (pathname === '/ws') {
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    return;
  }
  socket.destroy();
});

wss.on('connection', (ws, req) => {
  // Receiver errors (oversized frames, invalid UTF-8) belong to this peer.
  ws.on('error', () => ws.terminate());
  if (wss.clients.size > 128) { log('capacity', { clients: wss.clients.size }); ws.close(1013, 'Connection capacity reached'); return; }
  // The upgrade carries the guest cookie, so an unregistered visitor's allowance follows them
  // into the lobby without the page having to tell us who it thinks it is.
  const resumeToken = new URL(req.url || '/ws', 'http://localhost').searchParams.get('resume');
  // A peer inside the match-resume grace window keeps their seat but has no live socket;
  // sends to it must not take the relay down with them.
  const id = rooms.connect(message => { try { ws.send(message); } catch { /* socket already closed */ } }, guestIdFromCookieHeader(req.headers.cookie), resumeToken);
  const connectionVersion = rooms.connectionVersion(id);
  log('connect', { peer: id.slice(0, 8), clients: wss.clients.size });
  let messages = 0;
  let lastPong = Date.now();
  let beat = 0;
  ws.on('pong', () => { lastPong = Date.now(); });
  const interval = setInterval(() => {
    messages = 0;
    // Reap dead sockets: without pings a vanished client would hold its room
    // seat until TCP gives up (THU-2244 guest-cap leak on /mmo, same here).
    beat++;
    if (beat % Math.max(1, Math.round(Number(process.env.WS_PING_MS || 30_000) / 1000)) === 0) {
      if (Date.now() - lastPong > Number(process.env.WS_DEAD_MS || 75_000)) { ws.terminate(); return; }
      try { ws.ping(); } catch { ws.terminate(); }
    }
  }, 1000);

  ws.on('message', (data) => {
    if (++messages > 30) { log('rate-limit', { peer: id.slice(0, 8) }); ws.close(1008, 'Message rate exceeded'); return; }
    rooms.receive(id, data.toString());
  });

  ws.on('close', () => {
    clearInterval(interval);
    rooms.connectionLost(id, connectionVersion);
    log('disconnect', { peer: id.slice(0, 8), clients: wss.clients.size });
  });
});

process.on('uncaughtException', error => log('crash', { message: String(error).slice(0, 300) }));
process.on('unhandledRejection', error => log('error', { where: 'promise', message: String(error).slice(0, 300) }));

/**
 * Migrate before listening when a database is configured. Without one the service starts
 * exactly as it always did and the paid platform simply switches itself off, so a missing
 * DATABASE_URL degrades to free open play rather than an outage.
 */
async function startup() {
  const managed = managedBetaMigrations();
  try {
    await assertBetaDatabaseTargets();
    if (managed) await Promise.all([assertPlatformSchema(), assertMmoSchema()]);
  } catch {
    log('beta-db-target-failed', { message: 'Beta database identity or migration history could not be verified' });
    process.exitCode = 1;
    await Promise.allSettled([closeDatabase(), closeMmoDatabase()]);
    return;
  }
  if (!managed && databaseConfigured()) {
    try {
      await migrate();
    } catch (error) {
      log('db-migrate-failed', { message: String(error).slice(0, 300) });
      // Carrying on with a half-migrated schema would corrupt entitlements; stop instead.
      process.exitCode = 1;
      return;
    }
  }
  if (mmoGateway) {
    try {
      if (!managed) await mmoMigrate();
      mmoGateway!.start();
      mmoService!.start();
      log('mmo-start', { configured: true });
      // ADR 015: the wallet bridge is opt-in (MMO_STELLAR_BRIDGE=1); a bad
      // bridge configuration is logged and leaves the bridge off, never the world.
      try { await startBridgeWorker(log); } catch (error) {
        log('bridge-start-failed', { message: String(error).slice(0, 300) });
      }
    } catch (error) {
      // A broken MMO schema must not take classic play down with it.
      log('mmo-migrate-failed', { message: String(error).slice(0, 300) });
    }
  }
  server.listen(PORT, () => {
    log('start', { port: Number(PORT), commit: process.env.COMRADE_COMMIT || 'development', platform: platformEnabled(), ...configSummary() });
  });
}

void startup();
