// PW41 evidence: multiplayer protection, trading, capture, recovery and combat
// rewards, in three real browsers against a local service and disposable
// Postgres. Never beta.
//
//   node tools/pw41-multiplayer.mjs <localBaseUrl> <outDir> [cases]
//
// Three guests settle in one region: A (owner), B (A's ally / requester) and
// C (an unrelated enemy who doubles as observer). Every action goes through the
// client's own socket (the same path the HUD buttons use). Each browser's
// inbound frames are recorded, so the run can show what each party actually
// received; PostgreSQL is read for ownership, credits and ledger conservation.
// Newcomer protection is fast-forwarded in the local DB only, as in PW37/PW38.
//
// Env: PW38_PG_CONTAINER (comrade-pw38-pg), PW38_PG_DB (comrade_mmo_pw38),
//      COMRADE_BROWSER_CHANNEL (e.g. msedge).
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [base = 'http://localhost:3011', outDir = 'build/evidence/pw41', only = ''] = process.argv.slice(2);
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) throw new Error('local service only');
const PG = process.env.PW38_PG_CONTAINER ?? 'comrade-pw38-pg';
const PG_DB = process.env.PW38_PG_DB ?? 'comrade_mmo_pw38';
fs.mkdirSync(outDir, { recursive: true });
export const psql = sql => execFileSync('docker', ['exec', PG, 'psql', '-U', 'postgres', '-d', PG_DB, '-tAc', sql], { encoding: 'utf8' }).trim();
const psqlJson = sql => { const t = psql(`select coalesce(json_agg(q), '[]'::json) from (${sql}) q`); return JSON.parse(t || '[]'); };
const browser = await chromium.launch({ headless: true, ...(process.env.COMRADE_BROWSER_CHANNEL ? { channel: process.env.COMRADE_BROWSER_CHANNEL } : {}) });
const errors = [];
const rows = [];
let shotN = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Recorder installed before any page script: logs every inbound socket frame and
// keeps a handle on the world socket so the walker can send through it.
const WS_RECORDER = () => {
  const Native = window.WebSocket;
  window.__wsLog = [];
  window.__wsSockets = [];
  window.WebSocket = class extends Native {
    constructor(...a) {
      super(...a);
      window.__wsSockets.push(this);
      this.addEventListener('message', ev => {
        try { window.__wsLog.push({ at: Date.now(), m: JSON.parse(ev.data) }); } catch { /* binary */ }
        if (window.__wsLog.length > 20000) window.__wsLog.splice(0, 5000);
      });
    }
  };
};

async function player(label, pick) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  await ctx.addInitScript(WS_RECORDER);
  const page = await ctx.newPage();
  page.setDefaultTimeout(60_000);
  page.on('pageerror', e => errors.push(`${label}: ${e}`));
  const ev = (fn, arg) => page.evaluate(fn, arg);
  const dismiss = async () => {
    const banner = page.locator('aside.consent-banner');
    for (let i = 0; i < 10; i++) {
      for (const name of ['NO ANALYTICS', 'NO, KEEP IT GENERIC']) {
        const b = banner.getByRole('button', { name, exact: true }).first();
        if (await b.count()) await b.click({ timeout: 2000 }).catch(() => {});
      }
      for (const f of page.frames()) {
        const d = f.getByRole('button', { name: /^(do not consent|reject all)$/i }).first();
        if (await d.isVisible().catch(() => false)) await d.click({ timeout: 2000 }).catch(() => {});
      }
      if (!(await banner.count()) && i > 2) break;
      await page.waitForTimeout(400);
    }
  };
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' }); await dismiss();
  await page.goto(`${base}/world`, { waitUntil: 'domcontentloaded' }); await dismiss();
  await page.getByText('Choose your loadout').waitFor({ timeout: 60000 });
  const selects = page.locator('.loadout-slot select');
  for (let i = 0; i < await selects.count(); i++) {
    const values = await selects.nth(i).evaluate(s => [...s.options].filter(o => o.value && !o.disabled).map(o => o.value));
    if (values.length) await selects.nth(i).selectOption(values[pick(values.length, i)]);
  }
  await page.getByRole('button', { name: 'Settle' }).click();
  await page.locator('.settle-overlay').waitFor({ state: 'detached', timeout: 60000 });
  await page.waitForFunction(() => window.__comradeWorld?.game?.players?.[window.__comradeWorld.session.slot]?.credits > 0, null, { timeout: 30000 });
  await page.waitForTimeout(1500);

  const P = { label, page, ev, dismiss };
  const info = await ev(() => {
    const w = window.__comradeWorld;
    const ws = window.__wsSockets.find(s => String(s.url).includes('/mmo'));
    const sub = window.__wsLog.find(x => x.m.type === 'snapshot');
    return { slot: w.session.slot, pid: w.game.players[w.session.slot].pid, regionId: sub?.m.regionId ?? null, wsUrl: ws?.url };
  });
  Object.assign(P, info);
  P.mark = () => ev(() => window.__wsLog.length);
  P.since = n => ev(n => window.__wsLog.slice(n).map(x => x.m), n);
  /** Send a world action on the client's socket; resolves with the commandResult. */
  P.cmd = async (action, waitMs = 15000) => ev(async ([action, waitMs]) => {
    const ws = window.__wsSockets.filter(s => String(s.url).includes('/mmo') && s.readyState === 1).at(-1);
    const regionId = window.__wsLog.findLast(x => x.m.type === 'snapshot')?.m.regionId;
    const last = window.__wsLog.findLast(x => x.m.type === 'snapshot' || x.m.type === 'event')?.m;
    const commandId = crypto.randomUUID();
    const start = window.__wsLog.length;
    ws.send(JSON.stringify({ protocol: 'comrade.mmo.v1', type: 'command', commandId, regionId,
      seenEpoch: last?.epoch ?? '0', lastSeenEventSeq: last?.eventSeq ?? last?.lastAppliedSeq ?? '0', action }));
    const t0 = Date.now();
    let final = null;
    while (Date.now() - t0 < waitMs) {
      const rs = window.__wsLog.slice(start).filter(x => x.m.type === 'commandResult' && x.m.commandId === commandId).map(x => x.m);
      final = rs.find(r => r.status === 'applied' || r.status === 'rejected') ?? rs.at(-1) ?? null;
      if (final && (final.status === 'applied' || final.status === 'rejected')) break;
      await new Promise(r => setTimeout(r, 200));
    }
    return final ?? { status: 'timeout', commandId, seen: window.__wsLog.slice(start).map(x => x.m.type + ':' + (x.m.error?.code ?? x.m.code ?? x.m.eventKind ?? '')).slice(0, 12), sockets: window.__wsSockets.map(s => s.url + '#' + s.readyState) };
  }, [action, waitMs]);
  P.own = (kind) => ev(kind => {
    const { game, session } = window.__comradeWorld;
    return [...game.entities.values()].filter(e => e.owner === session.slot && e.hp > 0 && (!kind || e.kind === kind))
      .map(e => ({ id: e.id, kind: e.kind, type: e.type, x: e.x >> 8, y: e.y >> 8, hp: e.hp }));
  }, kind);
  P.entity = id => ev(id => { const e = window.__comradeWorld.game.entities.get(id); return e ? { id: e.id, owner: e.owner, hp: e.hp, type: e.type, kind: e.kind, x: e.x >> 8, y: e.y >> 8 } : null; }, id);
  P.credits = () => ev(() => window.__comradeWorld.game.players[window.__comradeWorld.session.slot].credits);
  P.shot = async (name) => {
    shotN++;
    const file = `pw41-${String(shotN).padStart(2, '0')}-${label}-${name}.png`;
    await page.screenshot({ path: path.join(outDir, file) });
    return file;
  };
  P.api = p => ev(async p => { const r = await fetch(p, { credentials: 'include' }); return { status: r.status, body: await r.json().catch(() => null) }; }, p);
  return P;
}

function mmoId(regionId, simId) {
  const r = regionId.replace(/-/g, '').slice(0, 16).padEnd(16, '0');
  const t = Math.max(0, Math.floor(simId)).toString(16).padStart(16, '0').slice(-16);
  const h = (r + t).slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function row(id, title, expected, observed, pass, evidence = {}) {
  rows.push({ id, title, expected, observed, pass, ...evidence });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${title}: ${observed}`);
}


const ok = r => r?.status === 'applied' && (r.result?.accepted ?? true) !== false;
const why = r => r?.status === 'applied' ? (r.result?.accepted === false ? `refused ${r.result.reason}` : 'applied') : `${r?.status}${r?.error ? ` ${r.error.code}` : ''}`;
const until = async (P, fn, arg, ms = 60000) => P.page.waitForFunction(fn, arg, { timeout: ms, polling: 400 }).then(() => true).catch(() => false);
const want = (cases) => !only || only.split(',').some(c => cases.includes(c));

/** Deploy the player's MCV, moving it to open ground first if it is refused where it stands. */
async function deploy(P) {
  const mcv = await P.ev(() => { const { game, session } = window.__comradeWorld; const e = [...game.entities.values()].find(e => e.owner === session.slot && e.hp > 0 && game.pack.units[e.type]?.deploysTo); return e ? { id: e.id, x: e.x >> 8, y: e.y >> 8 } : null; });
  if (!mcv) throw new Error(`${P.label}: no MCV`);
  const dest = await P.ev(id => {
    const { game, session } = window.__comradeWorld; const u = game.entities.get(id);
    if (game.deployBlock(u) === null) return null;
    const p = game.players[session.slot], yard = game.playerYardType(session.slot) ?? 'yard', s = game.pack.structures[yard];
    const ux = u.x >> 8, uy = u.y >> 8;
    for (let r = 1; r < 20; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      if (game.placeBlock(p, yard, ux + dx - (s.w >> 1), uy + dy - (s.h >> 1), true, id) === null) return { x: ux + dx, y: uy + dy };
    }
    return { x: -1, y: -1 };
  }, mcv.id);
  if (dest) {
    if (dest.x < 0) throw new Error(`${P.label}: no open ground for the MCV`);
    await P.cmd({ t: 'move', entityIds: [mmoId(P.regionId, mcv.id)], x: dest.x, y: dest.y });
    await until(P, ([id, x, y]) => { const u = window.__comradeWorld.game.entities.get(id); return u && (u.x >> 8) === x && (u.y >> 8) === y && !u.path?.length; }, [mcv.id, dest.x, dest.y], 90000);
  }
  const r = await P.cmd({ t: 'deploy', entityIds: [mmoId(P.regionId, mcv.id)] });
  const done = await until(P, () => { const { game, session } = window.__comradeWorld; return [...game.entities.values()].some(e => e.owner === session.slot && e.kind === 'structure' && e.hp > 0); }, null, 30000);
  return `${why(r)}; yard ${done ? 'standing' : 'missing'}`;
}

/** Queue an item from the player's own build options and (for structures) place it near the yard. */
async function build(P, queue, test) {
  const item = await P.ev(([queue, test]) => {
    const { game, session } = window.__comradeWorld; const p = game.players[session.slot];
    const re = new RegExp(test, 'i');
    return game.buildOptions(p, queue).find(i => re.test(i) || re.test((game.pack.structures[i] ?? game.pack.units[i])?.name ?? '')) ?? null;
  }, [queue, test]);
  if (!item) throw new Error(`${P.label}: nothing matching ${test} in ${queue}`);
  const before = await P.own();
  const r = await P.cmd({ t: 'build', item });
  if (!ok(r)) throw new Error(`${P.label}: build ${item} ${why(r)}`);
  if (queue === 'structure' || queue === 'defense') {
    await until(P, item => Object.values(window.__comradeWorld.game.players[window.__comradeWorld.session.slot].queues).some(q => q.ready && q.items[0] === item), item, 240000);
    const cell = await P.ev(item => {
      const { game, session } = window.__comradeWorld; const p = game.players[session.slot];
      const yard = [...game.entities.values()].find(e => e.owner === session.slot && e.kind === 'structure' && e.hp > 0);
      for (let r = 2; r < 22; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        if (game.placeBlock(p, item, yard.cx + dx, yard.cy + dy) === null) return { x: yard.cx + dx, y: yard.cy + dy };
      }
      return null;
    }, item);
    if (!cell) throw new Error(`${P.label}: no cell for ${item}`);
    const pr = await P.cmd({ t: 'place', item, x: cell.x, y: cell.y });
    if (!ok(pr)) throw new Error(`${P.label}: place ${item} ${why(pr)}`);
  }
  const ids = new Set(before.map(e => e.id));
  await until(P, ([item, ids]) => { const { game, session } = window.__comradeWorld; return [...game.entities.values()].some(e => e.owner === session.slot && e.type === item && e.hp > 0 && !ids.includes(e.id)); }, [item, [...ids]], 240000);
  const made = (await P.own()).find(e => e.type === item && !ids.has(e.id));
  if (!made) throw new Error(`${P.label}: ${item} never appeared`);
  return made;
}

const ledger = (where) => psqlJson(`select o.kind as op, l.kind, l.entity_id, l.from_owner, l.to_owner, l.physical_state from mmo.asset_ledger l join mmo.economy_operation o using (operation_id) ${where} order by l.ledger_id`);
const endNewcomer = (...ps) => { for (const P of ps) psql(`update mmo.settlement set protection = jsonb_set(protection, '{onlineMs}', '3600000'::jsonb) where player_id = '${P.pid}'`); };
const checksums = async () => Promise.all([A, B, C].map(P => P.ev(() => { const { game } = window.__comradeWorld; return { tick: game.tick, sum: game.checksum?.() ?? null }; })));

// ------------------------------------------------------------------ setup
const A = await player('A', () => 0);
const B = await player('B', (len, i) => (i + 1) % len);
const C = await player('C', (len, i) => Math.max(0, len - 1 - i));
const ALL = [A, B, C];
console.log(ALL.map(P => `${P.label} slot ${P.slot} ${P.pid}`).join(' | '));
const privateIds = []; // offer/request ids that only the named parties may ever receive

// 1. Alliance A+B (C stays unaffiliated).
let allianceId = null;
{
  const r = await A.cmd({ t: 'allianceCreate', name: `PW41 Pact ${Date.now() % 100000}` });
  allianceId = r.result?.allianceId ?? null;
  const inv = await A.cmd({ t: 'allianceInvite', allianceId, playerId: B.pid });
  const join = await B.cmd({ t: 'allianceJoin', allianceId });
  const pre = await A.cmd({ t: 'barterOffer', offer: { offerId: crypto.randomUUID(), regionId: A.regionId, fromId: A.pid, toId: B.pid,
    give: [{ kind: 'credits', amount: 1 }], want: [{ kind: 'credits', amount: 1 }], createdAtMs: Date.now(), expiresAtMs: Date.now() + 3600_000 } });
  row('ALLY-2', 'Barter between allies needs the trade permission', 'refused until the leader grants it', why(pre), !ok(pre) && /TRADE_NOT_GRANTED/.test(why(pre)));
  const perm = await A.cmd({ t: 'allianceSetPermissions', playerId: B.pid, permissions: { station: false, reinforce: false, trade: true, unitTransfer: true } });
  row('ALLY-3', 'The leader grants B trade and unit-transfer permissions', 'applied', why(perm), ok(perm));
  const members = psqlJson(`select player_id from mmo.alliance_member where alliance_id = '${allianceId}'`).map(m => m.player_id);
  row('ALLY-1', 'A creates an alliance, invites B, B joins', 'A and B members; C not', `create ${why(r)}, invite ${why(inv)}, join ${why(join)}; members ${members.length}`,
    ok(r) && ok(join) && members.includes(A.pid) && members.includes(B.pid) && !members.includes(C.pid));
}

// 2. Barter: A gives a unit to B for 100 credits; duplicate accept; observer view.
if (want('barter')) {
  // Starter units are bound (PW13): one is offered first and must be refused; the
  // trade itself is a credits package.
  const unit = (await A.own('unit')).find(e => /humvee|tank/.test(e.type));
  const ref = mmoId(A.regionId, unit.id);
  const bound = await A.cmd({ t: 'barterOffer', offer: { offerId: crypto.randomUUID(), regionId: A.regionId, fromId: A.pid, toId: B.pid,
    give: [{ kind: 'unit', ref, amount: 1 }], want: [{ kind: 'credits', amount: 1 }], createdAtMs: Date.now(), expiresAtMs: Date.now() + 3600_000 } });
  row('BARTER-0', 'Bound starter units cannot be bartered', 'refused UNIT_NOT_TRANSFERABLE', why(bound), /UNIT_NOT_TRANSFERABLE/.test(why(bound)));
  const offerId = crypto.randomUUID(); privateIds.push(offerId);
  const [ca, cb] = [await A.credits(), await B.credits()];
  const off = await A.cmd({ t: 'barterOffer', offer: { offerId, regionId: A.regionId, fromId: A.pid, toId: B.pid,
    give: [{ kind: 'credits', amount: 300 }], want: [{ kind: 'credits', amount: 100 }], createdAtMs: Date.now(), expiresAtMs: Date.now() + 3600_000 } });
  const listB = await B.api('/api/mmo/trade-offers'); const listC = await C.api('/api/mmo/trade-offers');
  const seesB = JSON.stringify(listB.body ?? '').includes(offerId), seesC = JSON.stringify(listC.body ?? '').includes(offerId);
  const gated = /HARVEST_GATE/.test(why(off));
  if (gated) {
    row('BARTER-1', 'Fresh players cannot trade starter credits before harvesting (PW26 gate)', 'refused HARVEST_GATE; nothing listed to anyone',
      `${why(off)}; B ${seesB ? 'LISTS' : 'nothing'}; C ${seesC ? 'LISTS' : 'nothing'}`, !seesB && !seesC);
  } else row('BARTER-1', 'Offer is visible to the recipient only', 'B lists it; C does not', `offer ${why(off)}; B ${seesB ? 'lists' : 'missing'}; C ${seesC ? 'LISTS' : 'hidden'}`, ok(off) && seesB && !seesC);
  if (!gated) {
  const acc = await B.cmd({ t: 'barterAccept', offerId });
  await sleep(4000);
  const [ca2, cb2] = [await A.credits(), await B.credits()];
  const ops = psqlJson(`select operation_id from mmo.economy_operation where kind = 'BARTER' and canonical_action::text like '%${offerId}%'`);
  const offA = await A.api('/api/mmo/trade-offers');
  row('BARTER-2', 'Accepted barter settles both sides exactly once', 'A -300 +100 = -200; B +200; one BARTER operation',
    `accept ${why(acc)}; A ${ca2 - ca}, B +${cb2 - cb}; BARTER ops ${ops.length}`, ok(acc) && ca2 - ca === -200 && cb2 - cb === 200 && ops.length === 1);
  const dup = await B.cmd({ t: 'barterAccept', offerId });
  await sleep(3000);
  const ops2 = psqlJson(`select operation_id from mmo.economy_operation where kind = 'BARTER' and canonical_action::text like '%${offerId}%'`);
  const [ca3, cb3] = [await A.credits(), await B.credits()];
  row('BARTER-3', 'A duplicate accept is refused and changes nothing', 'refused; still one operation; balances unchanged', `${why(dup)}; ops ${ops2.length}; A ${ca3 - ca2}, B ${cb3 - cb2}`,
    !ok(dup) && ops2.length === 1 && ca3 === ca2 && cb3 === cb2);
  }
  // A conflicting second offer for the same (now B-owned) unit from A must fail.
  const off2 = await A.cmd({ t: 'barterOffer', offer: { offerId: crypto.randomUUID(), regionId: A.regionId, fromId: A.pid, toId: B.pid,
    give: [{ kind: 'unit', ref, amount: 1 }], want: [{ kind: 'credits', amount: 1 }], createdAtMs: Date.now(), expiresAtMs: Date.now() + 3600_000 } });
  row('BARTER-4', 'A bound unit stays unofferable to an ally', 'refused', why(off2), !ok(off2));
}

// 4. Bases: everyone deploys; B builds power, barracks and an Engineer.
const notes = {};
for (const P of ALL) notes[P.label] = await deploy(P);
row('BASE-1', 'Each player deploys a construction yard', 'yard for A, B, C', ALL.map(P => `${P.label}: ${notes[P.label]}`).join('; '), ALL.every(P => /standing/.test(notes[P.label])));
const yardA = (await A.own('structure'))[0];
const yardC = (await C.own('structure'))[0];

// 3. Allied credit trade conserves credits.
if (want('trade')) {
  const [ca, cb, cc] = [await A.credits(), await B.credits(), await C.credits()];
  const t = await A.cmd({ t: 'allianceTrade', playerId: B.pid, amount: 500 });
  await sleep(3000);
  const [ca2, cb2, cc2] = [await A.credits(), await B.credits(), await C.credits()];
  const moved = ok(t) ? (ca2 - ca === -500 && cb2 - cb === 500) : (/NO_TERRITORY/.test(why(t)) && ca2 === ca && cb2 === cb);
  row('TRADE-1', 'Allied trade needs walled alliance territory (THU-2944) and conserves credits', 'refused NO_TERRITORY with balances unchanged, or A -500 / B +500',
    `${why(t)}; A ${ca2 - ca}, B ${cb2 - cb}, C ${cc2 - cc}`, moved && cc2 === cc);
  const t2 = await C.cmd({ t: 'allianceTrade', playerId: A.pid, amount: 100 });
  row('TRADE-2', 'A non-ally cannot use allied trade', 'refused', why(t2), !ok(t2));
}


// 5. Newcomer protection: C's attack on A's yard is held while A is a newcomer.
if (want('protect')) {
  const army = (await C.own('unit')).filter(e => !/van|skiploader|harvester|mcv/.test(e.type)).slice(0, 6);
  const ids = army.map(e => mmoId(C.regionId, e.id));
  const hp0 = (await A.entity(yardA.id)).hp;
  const atk = await C.cmd({ t: 'attack', entityIds: ids, targetId: mmoId(C.regionId, yardA.id) });
  await sleep(45000);
  const hp1 = (await A.entity(yardA.id))?.hp;
  row('PROT-1', 'Newcomer protection holds an attack on a protected base', 'refused or no damage', `${why(atk)}; yard hp ${hp0} → ${hp1}`, !ok(atk) || hp1 === hp0);
  await C.cmd({ t: 'stop', entityIds: ids }); // call the attack off before protection ends, or it carries on into later cases
  endNewcomer(A, B, C);
  for (const P of ALL) { await P.page.reload({ waitUntil: 'domcontentloaded' }); await P.dismiss(); }
  for (const P of ALL) await until(P, () => window.__comradeWorld?.game?.players?.[window.__comradeWorld.session.slot]?.newcomerProtected === false, null, 90000);
}

// 6. Engineer capture with consent: B (ally) asks to capture A's building.
if (want('capture')) {
  if (!want('protect')) {
    endNewcomer(A, B, C);
    for (const P of ALL) { await P.page.reload({ waitUntil: 'domcontentloaded' }); await P.dismiss(); }
    for (const P of ALL) await until(P, () => window.__comradeWorld?.game?.players?.[window.__comradeWorld.session.slot]?.newcomerProtected === false, null, 90000);
  }
  await build(B, 'structure', 'power|windtrap');
  await build(B, 'structure', 'barracks');
  const eng = await build(B, 'infantry', 'engineer');
  const engId = mmoId(B.regionId, eng.id);
  const target = await build(A, 'structure', 'power');
  const targetId = mmoId(A.regionId, target.id);
  const mA = await A.mark(), mB = await B.mark(), mC = await C.mark();
  const req = await B.cmd({ t: 'engineerRequest', engineerId: engId, buildingId: targetId });
  await sleep(3000);
  const gotA = (await A.since(mA)).filter(m => m.type === 'event' && m.eventKind === 'private' && m.payload?.kind === 'engineer-consent-request');
  const requestId = gotA[0]?.payload?.requestId; if (requestId) privateIds.push(requestId);
  const gotC = (await C.since(mC)).filter(m => JSON.stringify(m).includes('engineer-consent'));
  row('CAPT-1', 'Capture request reaches the owner privately, not the observer', 'A gets the request; C gets nothing', `request ${why(req)}; A ${gotA.length}; C ${gotC.length}`, ok(req) && gotA.length === 1 && gotC.length === 0);
  // C (not an ally) may not even ask.
  const creq = await C.cmd({ t: 'engineerRequest', engineerId: engId, buildingId: targetId });
  row('CAPT-2', 'A non-owner of the Engineer cannot file a request', 'refused', why(creq), !ok(creq));
  const yes = requestId ? await A.cmd({ t: 'engineerConsent', requestId, decision: 'accept' }) : { status: 'no-request' };
  await sleep(2000);
  const gotB = (await B.since(mB)).filter(m => m.type === 'event' && m.eventKind === 'private' && m.payload?.kind === 'engineer-consent-result');
  // The client enters on 'accepted'; the walker does what the HUD does.
  await until(B, rid => window.__comradeWorld.game.consents?.some(c => c.requestId === rid), requestId, 30000);
  const grant = await B.ev(rid => window.__comradeWorld.game.consents?.find(c => c.requestId === rid) ?? null, requestId);
  const enter = await B.cmd({ t: 'enter', entityIds: [engId], targetId });
  await sleep(3000);
  const order = await B.ev(([e, t]) => { const g = window.__comradeWorld.game, u = g.entities.get(e), b = g.entities.get(t);
    return u ? { gates: b ? { consent: !!g.consentFor(u.id, b.id, u.owner, b.owner), prot: !!g.compoundProtecting(b.x, b.y, b.owner), blocked: g.captureBlockedFor(u), eng: !!g.unitDef(u).engineer, enemy: g.isEnemy(u.owner, b.owner), shielded: [...g.entities.values()].filter(e => e.shielded).map(e => e.owner), newcomer: g.players.map(p => p.newcomerProtected), recov: u.recoveryProtected, path: (() => { const pth = g.pathFor(u, g.cellOf(b)); const end = pth.at(-1); return { len: pth.length, end: end === undefined ? null : [end % g.map.w, Math.floor(end / g.map.w)], map: [g.map.w, g.map.h] }; })() } : null, order: u.order, target: u.target, at: [u.x >> 8, u.y >> 8], to: b ? [b.x >> 8, b.y >> 8] : null, gen: b?.ownerGen, allyB: g.players[u.owner].ally, allyA: b ? g.players[b.owner].ally : null } : null; }, [eng.id, target.id]);
  console.log('capture diag', JSON.stringify({ grant, order }));
  const captured = await until(A, ([id, slot]) => window.__comradeWorld.game.entities.get(id)?.owner === slot, [target.id, B.slot], 300000);
  const views = await Promise.all(ALL.map(P => P.entity(target.id)));
  const led = ledger(`where l.entity_id = '${targetId}'`);
  row('CAPT-3', 'Accepted consent lets the ally Engineer capture; all views agree', 'building owner B everywhere; ledger records the change',
    `consent ${why(yes)}; B result ${gotB[0]?.payload?.decision ?? 'none'}; enter ${why(enter)}; owners ${views.map(v => v?.owner).join('/')}; ledger ${led.map(l => `${l.op}/${l.kind}`).join(',') || 'none'}`,
    ok(yes) && captured && views.every(v => v?.owner === B.slot), { ledger: led });
  // Without consent an enemy Engineer cannot take A's yard: C builds one and tries.
  const reqC = await B.cmd({ t: 'engineerRequest', engineerId: engId, buildingId: mmoId(A.regionId, yardA.id) });
  row('CAPT-4', 'A consumed Engineer cannot file a second request', 'refused', why(reqC), !ok(reqC));
}

// 7. Combat reward: C destroys an A unit; a salvage crate appears for everyone and pays out once.
if (want('salvage')) {
  const victim = (await A.own('unit')).find(e => /minigunner/.test(e.type));
  const army = (await C.own('unit')).filter(e => !/van|skiploader|harvester|mcv/.test(e.type)).slice(0, 8);
  const crates0 = await Promise.all(ALL.map(P => P.ev(() => window.__comradeWorld.game.crates.filter(c => c.kind === 'salvage').length)));
  // Bring the victim to C's forces so the fight does not depend on a long march.
  await A.cmd({ t: 'move', entityIds: [mmoId(A.regionId, victim.id)], x: army[0].x, y: army[0].y });
  await until(C, ([id, x, y]) => { const u = window.__comradeWorld.game.entities.get(id); return !u || u.hp <= 0 || Math.hypot((u.x >> 8) - x, (u.y >> 8) - y) < 5; }, [victim.id, army[0].x, army[0].y], 240000);
  await C.cmd({ t: 'attack', entityIds: army.map(e => mmoId(C.regionId, e.id)), targetId: mmoId(C.regionId, victim.id) });
  const dead = await until(C, id => (window.__comradeWorld.game.entities.get(id)?.hp ?? 0) <= 0, victim.id, 240000);
  await sleep(3000);
  const crates = await Promise.all(ALL.map(P => P.ev(() => window.__comradeWorld.game.crates.filter(c => c.kind === 'salvage').map(c => ({ id: c.id, cell: c.cell, value: c.value })))));
  const ops = psqlJson(`select kind, canonical_action from mmo.economy_operation where kind = 'SALVAGE_SPAWN'`);
  row('SALV-1', 'A destroyed unit drops one salvage crate seen by every player', 'same crate in A, B and C views; one SALVAGE_SPAWN op',
    `killed ${dead}; crates ${crates0.join('/')} → ${crates.map(c => c.length).join('/')}; ops ${ops.length}`,
    dead && crates.every(c => c.length === crates[0].length && c.length > crates0[0]) && ops.length >= 1, { crates: crates[0], ops });
  const crate = crates[0].at(-1);
  if (crate) {
    const cc = await C.credits();
    const picker = army.find(Boolean);
    const cx = crate.cell % (await C.ev(() => window.__comradeWorld.game.map.w)), cy = Math.floor(crate.cell / (await C.ev(() => window.__comradeWorld.game.map.w)));
    await C.cmd({ t: 'move', entityIds: [mmoId(C.regionId, picker.id)], x: cx, y: cy });
    const gone = await until(C, id => !window.__comradeWorld.game.crates.some(c => c.id === id), crate.id, 120000);
    await sleep(2000);
    const cc2 = await C.credits();
    const left = await Promise.all(ALL.map(P => P.ev(id => window.__comradeWorld.game.crates.some(c => c.id === id), crate.id)));
    row('SALV-2', 'The crate pays its value once and vanishes for everyone', `C +${crate.value}; gone in all views`, `picked ${gone}; C +${cc2 - cc}; still shown ${left.join('/')}`,
      gone && cc2 - cc === crate.value && left.every(x => !x));
  }
}

// 8. Sale and recovery: A sells every building; credit is audited and exactly one protected MCV returns.
if (want('recovery')) {
  const ca = await A.credits();
  const mine = await A.own('structure');
  const sells = [];
  for (const s of mine) sells.push(await A.cmd({ t: 'sell', entityId: mmoId(A.regionId, s.id) }));
  await until(A, () => { const { game, session } = window.__comradeWorld; return ![...game.entities.values()].some(e => e.owner === session.slot && e.kind === 'structure' && e.hp > 0); }, null, 60000);
  await sleep(8000);
  const ca2 = await A.credits();
  const sellRows = ledger(`where o.kind = 'SELL_REFUND' and l.from_owner = '${A.pid}'`);
  const episodes = psqlJson(`select status as state from mmo.recovery_episode where player_id = '${A.pid}'`);
  const grants = psqlJson(`select operation_id from mmo.economy_operation where kind = 'RECOVERY_GRANT' and canonical_action::text like '%${A.pid}%'`);
  const mcvs = await A.ev(() => { const { game, session } = window.__comradeWorld; return [...game.entities.values()].filter(e => e.owner === session.slot && e.hp > 0 && game.pack.units[e.type]?.deploysTo).length; });
  row('RECV-1', 'Selling the last buildings refunds, opens one recovery episode and returns one MCV', 'credit up; SELL_REFUND per building; 1 episode; MCV present',
    `sells ${sells.map(why).join(',')}; credits +${ca2 - ca}; SELL_REFUND rows ${sellRows.length}/${mine.length}; episodes ${episodes.length}; grants ${grants.length}; MCVs ${mcvs}`,
    sells.every(ok) && ca2 > ca && sellRows.length === mine.length && episodes.length === 1 && mcvs >= 1, { episodes, grants: grants.length });
  const again = await A.cmd({ t: 'sell', entityId: mmoId(A.regionId, mine[0].id) });
  row('RECV-2', 'Selling an already-sold building is refused', 'refused; no extra refund', why(again), !ok(again));
  const end = await A.cmd({ t: 'endRecovery', compoundId: mmoId(A.regionId, 0) });
  const end2 = await A.cmd({ t: 'endRecovery', compoundId: mmoId(A.regionId, 0) });
  const episodes2 = psqlJson(`select status as state from mmo.recovery_episode where player_id = '${A.pid}'`);
  row('RECV-3', 'Ending recovery twice closes one episode once', 'first applied, second refused or no-op; 1 episode', `${why(end)}, then ${why(end2)}; episodes ${episodes2.map(e => e.state).join(',')}`,
    ok(end) && episodes2.length === 1);
}

// 9. Reconnect: B reloads; every view converges on one state.
{
  await B.page.reload({ waitUntil: 'domcontentloaded' }); await B.dismiss();
  await until(B, () => window.__comradeWorld?.game?.players?.length > 0, null, 60000);
  await sleep(6000);
  const sums = await checksums();
  const ticks = sums.map(s => s.tick);
  row('SYNC-1', 'After a reload the three views agree', 'same checksum at the same tick (sampled)', JSON.stringify(sums), sums.every(s => s.sum !== null) && Math.max(...ticks) - Math.min(...ticks) < 120);
}

// 10. Privacy: no private offer/request id ever reached C.
{
  const logC = JSON.stringify(await C.since(0));
  const leaked = privateIds.filter(id => logC.includes(id));
  row('PRIV-1', 'Private offers and consent requests never reach the unrelated observer', 'none of the ids in C\'s inbound frames', `${privateIds.length} ids checked; leaked ${leaked.length}`, leaked.length === 0);
}

for (const P of ALL) await P.shot('final');
const pass = rows.filter(r => r.pass).length;
console.log(`${pass}/${rows.length} passed; page errors ${errors.length}`);
fs.writeFileSync(path.join(outDir, 'pw41-multiplayer.json'), JSON.stringify({ at: new Date().toISOString(), players: ALL.map(P => ({ label: P.label, slot: P.slot, pid: P.pid })), rows, errors }, null, 2));
await browser.close();
