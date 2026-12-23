// PW38 flow evidence: the multi-step persistent-world journeys the HUD must
// carry a player through, in a real browser against a local service.
//
//   node tools/pw38-flows-evidence.mjs <baseUrl> <outDir> [WxH@DPR]
//
// Steps: settle and deploy; reconnect (socket dropped while a placement and a
// notice are showing); busy-base pan with a panel open while your own units
// force-fire on your yard; losing the last building, protected recovery,
// redeploying the recovery MCV and rebuilding power and barracks until the
// episode ends; and sending a unit over the frontier.
//
// Local only. The newcomer hour is fast-forwarded by setting the guest's
// recorded online time to the full hour in the *local* test database
// (PW38_PG_CONTAINER, default comrade-pw38-pg); the service's own rules then
// end the protection on the next evaluation. Never point this at beta.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [base = 'http://localhost:3011', outDir = 'build/evidence/pw38-flows', size = '1920x1080@1'] = process.argv.slice(2);
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) throw new Error('local service only');
const PG = process.env.PW38_PG_CONTAINER ?? 'comrade-pw38-pg';
const PG_DB = process.env.PW38_PG_DB ?? 'comrade_mmo_pw38';
const [wh, dprS] = size.split('@');
const [w, h] = wh.split('x').map(Number);
fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.COMRADE_BROWSER_CHANNEL ? { channel: process.env.COMRADE_BROWSER_CHANNEL } : {}) });
const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: Number(dprS ?? 1) });
// Keep a handle on every socket so the reconnect step can drop the live one.
await ctx.addInitScript(() => {
  const Native = window.WebSocket;
  window.__sockets = [];
  window.WebSocket = class extends Native { constructor(...a) { super(...a); window.__sockets.push(this); } };
});
const page = await ctx.newPage();
page.setDefaultTimeout(60_000);
const errors = [];
page.on('pageerror', e => errors.push(String(e)));
const steps = [];
let n = 0;
const shot = async (name, note = '') => {
  n++;
  const file = path.join(outDir, `flows-${size}-${String(n).padStart(2, '0')}-${name}.png`);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: file });
  steps.push({ step: name, note, file: path.basename(file) });
  console.log(`${name}: ${note}`);
};
// PW38_ONLY=crossing,... runs just those steps (settling and deploying always run).
const ONLY = process.env.PW38_ONLY ? new Set(['settled', 'deployed', ...process.env.PW38_ONLY.split(',')]) : null;
const step = async (name, fn) => {
  if (ONLY && !ONLY.has(name)) return true;
  try { const note = await fn(); await shot(name, note ?? ''); return true; }
  catch (e) { await shot(name, `FAILED: ${String(e.message ?? e).split('\n')[0]}`); return false; }
};
const ev = page.evaluate.bind(page);
const waitFor = (fn, arg, ms) => page.waitForFunction(fn, arg, { timeout: ms, polling: 250 });
const canvasPoint = async (lx, ly) => {
  const box = await page.locator('.battle-canvas').boundingBox();
  const p = await ev(([x, y]) => window.__comradeWorld.renderer.toScreen(x, y), [lx, ly]);
  return { x: box.x + p.x, y: box.y + p.y };
};
/** Park the pointer mid-canvas: a pointer left at the edge keeps edge-scrolling the view. */
const park = async () => { const b = await page.locator('.battle-canvas').boundingBox(); await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); };
const centerOnLeptons = (x, y) => ev(([x, y]) => window.__comradeWorld.renderer.centerOn(Math.floor(x / 256), Math.floor(y / 256)), [x, y]);
const text = sel => page.locator(sel).first().innerText({ timeout: 1000 }).catch(() => '');
const mine = (filter) => ev(f => {
  const { game, session } = window.__comradeWorld;
  return [...game.entities.values()].filter(e => e.owner === session.slot && e.hp > 0 && (f === 'structure' ? e.kind === 'structure'
    : f === 'mcv' ? e.kind === 'unit' && game.pack.units[e.type]?.deploysTo
    : f === 'combat' ? e.kind === 'unit' && !game.pack.units[e.type]?.deploysTo && !game.pack.units[e.type]?.harvester && (game.pack.units[e.type]?.weapon || game.pack.units[e.type]?.weapons)
    : true)).map(e => ({ id: e.id, type: e.type, x: e.x, y: e.y, cx: e.cx, cy: e.cy, bound: e.bound, rp: !!e.recoveryProtected }));
}, filter);
const me = () => ev(() => { const { game, session } = window.__comradeWorld; const p = game.players[session.slot]; return { pid: p.pid, credits: p.credits, newcomer: p.newcomerProtected, recovering: p.recovering === true }; });
const psql = sql => execFileSync('docker', ['exec', PG, 'psql', '-U', 'postgres', '-d', PG_DB, '-tAc', sql], { encoding: 'utf8' }).trim();

async function dismissConsent() {
  const banner = page.locator('aside.consent-banner');
  for (let i = 0; i < 10; i++) {
    for (const name of ['NO ANALYTICS', 'NO, KEEP IT GENERIC']) {
      const btn = banner.getByRole('button', { name, exact: true }).first();
      if (await btn.count()) await btn.click({ timeout: 2000 }).catch(() => {});
    }
    for (const frame of page.frames()) {
      const decline = frame.getByRole('button', { name: /^(do not consent|reject all)$/i }).first();
      if (await decline.isVisible().catch(() => false)) await decline.click({ timeout: 2000 }).catch(() => {});
    }
    if (!(await banner.count()) && i > 2) break;
    await page.waitForTimeout(400);
  }
}

/** Deploy whichever MCV I have: where it stands, else on the nearest open ground on screen. */
async function deployMcv() {
  const [m] = await mine('mcv');
  if (!m) throw new Error('no MCV');
  await centerOnLeptons(m.x, m.y);
  await page.waitForTimeout(600);
  const block = await ev(id => { const { game } = window.__comradeWorld; return game.deployBlock(game.entities.get(id)); }, m.id);
  if (block === null) {
    const p = await canvasPoint(m.x, m.y);
    await page.mouse.click(p.x, p.y); await page.waitForTimeout(300); await page.mouse.click(p.x, p.y);
  } else {
    const dest = await ev(([mx, my, id]) => {
      const { game, session, renderer } = window.__comradeWorld;
      const p = game.players[session.slot], yard = game.playerYardType(session.slot) ?? 'yard', s = game.pack.structures[yard];
      const c = document.querySelector('.battle-canvas').getBoundingClientRect();
      const ux = Math.floor(mx / 256), uy = Math.floor(my / 256);
      for (let r = 1; r < 16; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = ux + dx, y = uy + dy;
        if (game.placeBlock(p, yard, x - (s.w >> 1), y - (s.h >> 1), true, id) !== null) continue;
        const sc = renderer.toScreen((x + 0.5) * 256, (y + 0.5) * 256);
        if (sc.x > 30 && sc.y > 30 && sc.x < c.width - 30 && sc.y < c.height - 30) return { x, y };
      }
      return null;
    }, [m.x, m.y, m.id]);
    if (!dest) throw new Error(`MCV blocked (${block}) and no open ground on screen`);
    let p = await canvasPoint(m.x, m.y);
    await page.mouse.click(p.x, p.y); await page.waitForTimeout(250);
    p = await canvasPoint((dest.x + 0.5) * 256, (dest.y + 0.5) * 256);
    await page.mouse.click(p.x, p.y);
    await waitFor(([id, x, y]) => { const u = window.__comradeWorld.game.entities.get(id); return !!u && Math.floor(u.x / 256) === x && Math.floor(u.y / 256) === y && !u.path?.length; }, [m.id, dest.x, dest.y], 60000);
    await page.waitForTimeout(600);
    p = await canvasPoint((dest.x + 0.5) * 256, (dest.y + 0.5) * 256);
    await page.mouse.click(p.x, p.y); await page.waitForTimeout(250);
    await page.keyboard.press('d');
  }
  await waitFor(() => { const { game, session } = window.__comradeWorld; return [...game.entities.values()].some(e => e.owner === session.slot && e.kind === 'structure' && e.hp > 0); }, null, 20000);
  await park();
  return block === null ? 'deployed where it stood' : `refused where it stood (${block}), moved and deployed`;
}

/** Queue a structure from the sidebar, wait for READY, place it on the first allowed cell near the yard. */
async function buildAndPlace(match, label) {
  await page.locator('.pw-hud .tabs button', { hasText: 'Base' }).click();
  // A building finished before the base fell stays READY: place that instead of buying another.
  const already = await ev(m => { const { game, session } = window.__comradeWorld; const q = Object.values(game.players[session.slot].queues).find(q => q.ready); return !!q && (game.pack.structures[q.items[0]]?.name ?? '').includes(m); }, match);
  if (!already) {
    const card = page.locator('.pw-item', { hasText: match }).first();
    await card.waitFor({ timeout: 15000 });
    await card.click();
  }
  await waitFor(sel => [...document.querySelectorAll(sel)].some(b => /READY/.test(b.textContent ?? '')), '.pw-item', 180000);
  await page.locator('.pw-item.ready').first().click();
  const cell = await ev(() => {
    const { game, session, renderer } = window.__comradeWorld;
    const p = game.players[session.slot];
    const item = Object.values(p.queues).find(q => q.ready)?.items[0];
    const yard = [...game.entities.values()].find(e => e.owner === session.slot && e.kind === 'structure' && e.hp > 0);
    const c = document.querySelector('.battle-canvas').getBoundingClientRect();
    for (let r = 2; r < 12; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const x = yard.cx + dx, y = yard.cy + dy;
      if (game.placeBlock(p, item, x, y) !== null) continue;
      const s = game.pack.structures[item];
      const sc = renderer.toScreen((x + s.w / 2) * 256, (y + s.h / 2) * 256);
      if (sc.x > 30 && sc.y > 30 && sc.x < c.width - 30 && sc.y < c.height - 30) return { item, x, y, w: s.w, h: s.h };
    }
    return null;
  });
  if (!cell) throw new Error(`no valid cell for ${label}`);
  const p = await canvasPoint((cell.x + cell.w / 2) * 256, (cell.y + cell.h / 2) * 256);
  await page.mouse.move(p.x, p.y); await page.waitForTimeout(300);
  await page.mouse.click(p.x, p.y);
  await park();
  await waitFor(item => { const { game, session } = window.__comradeWorld; return [...game.entities.values()].some(e => e.owner === session.slot && e.kind === 'structure' && e.type === item && e.hp > 0); }, cell.item, 20000);
  return `${label} placed at ${cell.x},${cell.y}`;
}

// --- settle -------------------------------------------------------------
await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
await page.waitForResponse(r => r.url().includes('/api/me') && r.ok(), { timeout: 20000 }).catch(() => {});
await dismissConsent();
await page.goto(`${base}/world`, { waitUntil: 'domcontentloaded' });
await dismissConsent();
await step('settled', async () => {
  await page.getByText('Choose your loadout').waitFor({ timeout: 30000 });
  const selects = page.locator('.loadout-slot select');
  for (let i = 0; i < 3; i++) await selects.nth(i).selectOption('td:gdi');
  await page.getByRole('button', { name: 'Settle' }).click();
  await page.locator('.settle-overlay').waitFor({ state: 'detached', timeout: 60000 });
  await waitFor(() => window.__comradeWorld?.game?.players?.[window.__comradeWorld.session.slot]?.credits > 0, null, 30000);
  await page.waitForTimeout(2000);
  return `slot ${await ev(() => window.__comradeWorld.session.slot)}; next: ${await text('.pw-next span')}`;
});
await step('deployed', deployMcv);

// --- reconnect: stale cues --------------------------------------------------
await step('before-drop', async () => {
  await page.locator('.pw-hud .tabs button', { hasText: 'Base' }).click();
  await page.locator('.pw-item', { hasText: 'Power Plant' }).first().click();
  await waitFor(() => [...document.querySelectorAll('.pw-item')].some(b => /READY/.test(b.textContent ?? '')), null, 120000);
  await page.locator('.pw-item.ready').first().click();
  const [y] = await mine('structure');
  const p = await canvasPoint(y.x, y.y);
  await page.mouse.move(p.x, p.y); await page.waitForTimeout(400);
  await page.mouse.click(p.x, p.y); // refused: occupied → notice
  await page.waitForTimeout(300);
  const [u] = await mine('combat');
  await ev(id => { window.__comradeWorld.renderer.selected = new Set([id]); }, u.id);
  return `placing with hint "${await text('.pw-place-hint')}", notice "${await text('.notice')}", 1 unit selected`;
});
await step('dropped', async () => {
  await ctx.setOffline(true);
  await ev(() => window.__sockets.filter(s => /\/mmo/.test(s.url) && s.readyState < 2).forEach(s => s.close()));
  await waitFor(() => /RECONNECT|OFFLINE/i.test(document.querySelector('.pw-hud .conn')?.textContent ?? ''), null, 15000);
  await page.waitForTimeout(1500);
  return `pill "${await text('.pw-hud .conn')}", next "${await text('.pw-next span')}", hint "${await text('.pw-place-hint')}"`;
});
await step('reconnected', async () => {
  await ctx.setOffline(false);
  await waitFor(() => /LIVE/i.test(document.querySelector('.pw-hud .conn')?.textContent ?? ''), null, 60000);
  await page.waitForTimeout(2500);
  const stale = await ev(() => {
    const { game, renderer } = window.__comradeWorld;
    return { deadSelected: [...renderer.selected].filter(id => !game.entities.get(id) || game.entities.get(id).hp <= 0).length, selected: renderer.selected.size };
  });
  return `pill "${await text('.pw-hud .conn')}", next "${await text('.pw-next span')}", notice "${await text('.notice')}", hint "${await text('.pw-place-hint')}", selected ${stale.selected} (dead ${stale.deadSelected})`;
});
await page.keyboard.press('Escape');

// --- crossing: try each edge until the region accepts one ----------------------
await step('crossing', async () => {
  const [u] = await mine('combat');
  const edges = await ev(id => {
    const { game } = window.__comradeWorld;
    const e = game.entities.get(id);
    const cx = Math.floor(e.x / 256), cy = Math.floor(e.y / 256);
    const { w, h } = game.map, opts = [];
    for (let k = 1; k < 8; k++) {
      const fx = Math.round(w * k / 8), fy = Math.round(h * k / 8);
      opts.push({ x: 0, y: fy }, { x: w - 1, y: fy }, { x: fx, y: 0 }, { x: fx, y: h - 1 });
    }
    return opts.sort((a, b) => Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy));
  }, u.id);
  const refused = [];
  // A single-region test world has no land beyond any edge: then this step records the refusal only.
  for (const edge of edges.slice(0, 6)) {
    await ev(id => { window.__comradeWorld.renderer.selected = new Set([id]); }, u.id);
    await ev(([x, y]) => window.__comradeWorld.renderer.centerOn((x + 0.5) * 256, (y + 0.5) * 256), [edge.x, edge.y]);
    await page.waitForTimeout(600);
    const p = await canvasPoint((edge.x + 0.5) * 256, (edge.y + 0.5) * 256);
    await page.mouse.click(p.x, p.y);
    await park();
    await page.waitForTimeout(2000);
    const notice = await text('.notice');
    if (!/Moving on across/i.test(notice) || /end of the world|not open|No way across|bridge is down/i.test(notice)) { refused.push(`${edge.x},${edge.y}: "${notice}"`); if (refused.length <= 3) await shot('crossing-refused', notice); continue; }
    await waitFor(id => !window.__comradeWorld.game.entities.get(id), u.id, 240000).catch(() => {});
    const gone = await ev(id => !window.__comradeWorld.game.entities.get(id), u.id);
    await page.getByRole('button', { name: /crossing/i }).first().click().catch(() => {});
    await page.waitForTimeout(1500);
    const panel = (await text('.notes-panel')).replace(/\s+/g, ' ').slice(0, 200);
    await page.getByRole('button', { name: /crossing/i }).first().click().catch(() => {});
    return `refused first: ${refused.join(' | ') || 'none'}; crossed at ${edge.x},${edge.y}; left this region: ${gone}; panel "${panel}"`;
  }
  throw new Error(`every edge refused: ${refused.join(' | ')}`);
});

// --- end newcomer protection (local DB fast-forward), busy pan under fire ----
await step('protection-ended', async () => {
  const { pid } = await me();
  const before = psql(`select protection->>'status' from mmo.settlement where player_id = '${pid}'`);
  psql(`update mmo.settlement set protection = jsonb_set(protection, '{onlineMs}', '3600000'::jsonb) where player_id = '${pid}'`);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await dismissConsent();
  await waitFor(() => window.__comradeWorld?.game?.players?.[window.__comradeWorld.session.slot]?.newcomerProtected === false, null, 60000);
  await page.waitForTimeout(1500);
  return `local DB: newcomer ${before} → ${psql(`select protection->>'status' from mmo.settlement where player_id = '${pid}'`)}; sim newcomerProtected=false`;
});
let yardId = 0;
await step('force-fire-own-yard', async () => {
  for (const s of await mine('structure')) if (s.type !== (await ev(() => window.__comradeWorld.game.playerYardType(window.__comradeWorld.session.slot)))) {
    // Only the yard should remain the last building; a placed power plant is sold first.
    await ev(id => window.__comradeWorld.session.issue({ t: 'sell', id }), s.id);
  }
  const [yard] = await mine('structure');
  yardId = yard.id;
  await centerOnLeptons(yard.x, yard.y);
  await page.waitForTimeout(500);
  const units = await mine('combat');
  const box = await page.locator('.battle-canvas').boundingBox();
  await page.mouse.move(box.x + 80, box.y + 80); await page.mouse.down();
  await page.mouse.move(box.x + box.width - 80, box.y + box.height - 80, { steps: 6 }); await page.mouse.up();
  await park();
  await centerOnLeptons(yard.x, yard.y);
  await page.waitForTimeout(400);
  const sel = await ev(() => window.__comradeWorld.renderer.selected.size);
  const p = await canvasPoint(yard.x, yard.y);
  await page.keyboard.down('Control'); await page.mouse.click(p.x, p.y); await page.keyboard.up('Control');
  await park();
  await waitFor(id => { const e = window.__comradeWorld.game.entities.get(id); return !e || e.hp < e.maxHp; }, yardId, 30000);
  return `${units.length} combat units, box-selected ${sel}, Ctrl+click force-fire on own yard`;
});
await step('busy-pan-panel-open', async () => {
  await page.getByRole('button', { name: /players/i }).first().click().catch(() => {});
  const sel0 = await ev(() => [...window.__comradeWorld.renderer.selected].sort().join(','));
  for (const k of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp']) { await page.keyboard.down(k); await page.waitForTimeout(450); await page.keyboard.up(k); }
  await park();
  await page.mouse.wheel(0, -300); await page.waitForTimeout(400);
  const sel1 = await ev(() => [...window.__comradeWorld.renderer.selected].sort().join(','));
  const yard = await ev(id => { const e = window.__comradeWorld.game.entities.get(id); return e ? `${e.hp}/${e.maxHp}` : 'gone'; }, yardId);
  return `selection stable through pan+zoom: ${sel0 === sel1}; yard ${yard}; panel open`;
});
await page.getByRole('button', { name: /players/i }).first().click().catch(() => {});

// --- recovery -------------------------------------------------------------
await step('last-building-lost', async () => {
  await waitFor(id => !window.__comradeWorld.game.entities.get(id) || window.__comradeWorld.game.entities.get(id).hp <= 0, yardId, 45 * 60_000);
  await page.waitForTimeout(1500);
  return `yard destroyed; next "${await text('.pw-next span')}"`;
});
await step('recovery-granted', async () => {
  await waitFor(() => { const { game, session } = window.__comradeWorld; return game.players[session.slot].recovering === true && [...game.entities.values()].some(e => e.owner === session.slot && e.hp > 0 && e.recoveryProtected && game.pack.units[e.type]?.deploysTo); }, null, 120000);
  const [m] = await mine('mcv');
  await centerOnLeptons(m.x, m.y);
  await page.waitForTimeout(1200);
  return `banner "${await text('.recovery-banner span')}", chip "${await text('.res.recovering')}", next "${await text('.pw-next span')}", protected MCV ${m.id}`;
});
await step('recovery-redeployed', deployMcv);
await step('recovery-power', async () => buildAndPlace('Power Plant', 'power plant'));
await step('recovery-barracks', async () => {
  const r = await buildAndPlace('Barracks', 'barracks');
  return `${r}; next "${await text('.pw-next span')}"`;
});
await step('recovery-ended', async () => {
  await waitFor(() => { const { game, session } = window.__comradeWorld; return game.players[session.slot].recovering !== true; }, null, 120000);
  await page.waitForTimeout(1500);
  return `banner gone: ${!(await page.locator('.recovery-banner').count())}; next "${await text('.pw-next span')}"`;
});

fs.writeFileSync(path.join(outDir, `flows-${size}-report.json`), JSON.stringify({ size, steps, errors }, null, 2));
console.log(`${size} ${steps.filter(s => s.note.startsWith('FAILED')).length ? steps.filter(s => s.note.startsWith('FAILED')).map(s => s.step).join(',') + ' FAILED' : 'all steps ok'}; page errors ${errors.length}`);
await browser.close();
