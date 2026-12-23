// PW38 evidence: walk the persistent-world HUD as a fresh guest at each canvas
// size and device pixel ratio, saving a frame at every visible state.
//
//   node tools/pw38-hud-evidence.mjs <baseUrl> <outDir> <label>
//
// Needs a local service with MMO_ALLOW_GUESTS=1 behind <baseUrl> (the web dev
// server proxies /api and /mmo). COMRADE_BROWSER_CHANNEL=msedge uses system Edge.
// Every step is best-effort and still screenshots, so the same script records
// the "before" build (where some steps fail visibly) and the "after" build.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const [base = 'http://localhost:3011', outDir = 'build/evidence/pw38', label = 'after'] = process.argv.slice(2);
const SIZES = [[1280, 720], [1920, 1080], [2560, 1440]];
const DPRS = [1, 2];
const only = process.env.PW38_ONLY; // e.g. "1280x720@1"
fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.COMRADE_BROWSER_CHANNEL ? { channel: process.env.COMRADE_BROWSER_CHANNEL } : {}) });
const report = [];

const world = page => page.evaluate.bind(page);

// Decline the privacy banner and any consent dialog (as tools/browser-smoke.mjs does)
// so no overlay covers the HUD; the most privacy-preserving choice every time.
async function dismissConsent(page) {
  const banner = page.locator('aside.consent-banner');
  const fcRoot = page.locator('.fc-consent-root, .fc-dialog');
  for (let i = 0; i < 12; i++) {
    for (const name of ['NO ANALYTICS', 'NO, KEEP IT GENERIC']) {
      const btn = banner.getByRole('button', { name, exact: true }).first();
      if (await btn.count()) await btn.click({ timeout: 2000 }).catch(() => {});
    }
    if (await fcRoot.count()) for (const frame of page.frames()) {
      const decline = frame.getByRole('button', { name: /^(do not consent|reject all)$/i }).first();
      if (await decline.isVisible().catch(() => false)) { await decline.click({ timeout: 2000 }).catch(() => {}); break; }
    }
    if (!(await banner.count()) && !(await fcRoot.count()) && i > 2) break;
    await page.waitForTimeout(500);
  }
}

for (const [w, h] of SIZES) for (const dpr of DPRS) {
  const tag = `${w}x${h}@${dpr}`;
  if (only && only !== tag) continue;
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: dpr });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const steps = [];
  let n = 0;
  const shot = async (name, note = '') => {
    n++;
    const file = path.join(outDir, `${label}-${tag}-${String(n).padStart(2, '0')}-${name}.png`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: file });
    steps.push({ step: name, note, file: path.basename(file) });
  };
  const step = async (name, fn) => {
    try { const note = await fn(); await shot(name, note ?? ''); }
    catch (e) { await shot(name, `FAILED: ${String(e.message ?? e).split('\n')[0]}`); }
  };
  const ev = world(page);
  const canvasPoint = async (lx, ly) => {
    const box = await page.locator('.battle-canvas').boundingBox();
    const p = await ev(([x, y]) => window.__comradeWorld.renderer.toScreen(x, y), [lx, ly]);
    return { x: box.x + p.x, y: box.y + p.y };
  };
  const waitFor = async (fn, arg, ms) => page.waitForFunction(fn, arg, { timeout: ms, polling: 250 });

  // The guest cookie is issued on the first visit (GET /api/me from the war room).
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForResponse(r => r.url().includes('/api/me') && r.ok(), { timeout: 20000 }).catch(() => {});
  await dismissConsent(page);
  await page.goto(`${base}/world`, { waitUntil: 'domcontentloaded' });
  await dismissConsent(page);
  await step('loadout', async () => { await page.getByText('Choose your loadout').waitFor({ timeout: 30000 }); });
  await step('settled', async () => {
    const selects = page.locator('.loadout-slot select');
    for (let i = 0; i < 3; i++) await selects.nth(i).selectOption('td:gdi');
    await page.getByRole('button', { name: 'Settle' }).click();
    await page.locator('.settle-overlay').waitFor({ state: 'detached', timeout: 60000 });
    await waitFor(() => window.__comradeWorld?.game?.players?.[window.__comradeWorld.session.slot]?.credits > 0, null, 30000);
    await page.waitForTimeout(2500);
  });
  const mcvAt = () => ev(() => {
    const { game, session } = window.__comradeWorld;
    const mcv = [...game.entities.values()].find(e => e.owner === session.slot && e.kind === 'unit' && e.hp > 0 && game.pack.units[e.type]?.deploysTo);
    return mcv ? { x: mcv.x, y: mcv.y, id: mcv.id, block: typeof game.deployBlock === 'function' ? game.deployBlock(mcv) : 'n/a' } : null;
  });
  const hasBase = () => ev(() => { const { game, session } = window.__comradeWorld; return [...game.entities.values()].some(e => e.owner === session.slot && e.kind === 'structure' && e.hp > 0); });
  await step('deploy-mcv', async () => {
    let m = await mcvAt();
    if (!m) throw new Error('no MCV');
    await ev(([x, y]) => window.__comradeWorld.renderer.centerOn(Math.floor(x / 256), Math.floor(y / 256)), [m.x, m.y]);
    await page.waitForTimeout(600);
    let p = await canvasPoint(m.x, m.y);
    await page.mouse.click(p.x, p.y); await page.waitForTimeout(300); await page.mouse.click(p.x, p.y);
    await page.waitForTimeout(700);
    if (await hasBase()) return 'deployed where it stood';
    m = await mcvAt();
    return `refused where it stood (${m?.block}); the notice explains why`;
  });
  if (!(await hasBase().catch(() => false))) await step('deploy-moved', async () => {
    const m = await mcvAt();
    if (!m) throw new Error('no MCV');
    const dest = await ev(([mx, my, id]) => {
      const { game, session, renderer } = window.__comradeWorld;
      const me = game.players[session.slot], yard = game.playerYardType(session.slot) ?? 'yard', s = game.pack.structures[yard];
      const c = document.querySelector('.battle-canvas').getBoundingClientRect();
      const ux = Math.floor(mx / 256), uy = Math.floor(my / 256);
      for (let r = 1; r < 14; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = ux + dx, y = uy + dy;
        if (game.placeBlock(me, yard, x - (s.w >> 1), y - (s.h >> 1), true, id) !== null) continue;
        const sc = renderer.toScreen((x + 0.5) * 256, (y + 0.5) * 256);
        if (sc.x > 30 && sc.y > 30 && sc.x < c.width - 30 && sc.y < c.height - 30) return { x, y };
      }
      return null;
    }, [m.x, m.y, m.id]);
    if (!dest) throw new Error('no open ground on screen');
    const p = await canvasPoint((dest.x + 0.5) * 256, (dest.y + 0.5) * 256);
    await page.mouse.click(p.x, p.y);
    await waitFor(([x, y]) => { const { game, session } = window.__comradeWorld; const u = [...game.entities.values()].find(e => e.owner === session.slot && e.kind === 'unit' && game.pack.units[e.type]?.deploysTo); return !!u && Math.floor(u.x / 256) === x && Math.floor(u.y / 256) === y && !u.path?.length; }, [dest.x, dest.y], 40000);
    await page.waitForTimeout(800);
    const n = await mcvAt();
    const q = await canvasPoint(n.x, n.y);
    await page.keyboard.press('d');
    await waitFor(() => { const { game, session } = window.__comradeWorld; return [...game.entities.values()].some(e => e.owner === session.slot && e.kind === 'structure' && e.hp > 0); }, null, 20000);
    void q;
    await page.waitForTimeout(1500);
    return `moved to open ground ${dest.x},${dest.y} and deployed (D)`;
  });
  let power = null;
  await step('queue-power', async () => {
    power = await ev(() => {
      const { game, session } = window.__comradeWorld; const me = game.players[session.slot];
      const list = [...game.buildOptions(me, 'structure')];
      const i = list.findIndex(id => (game.pack.structures[id]?.power ?? 0) > 0);
      return i < 0 ? null : { id: list[i], index: i };
    });
    if (!power) throw new Error('no power plant option');
    await page.locator('.tabs button').first().click();
    await page.locator('.build-list button').nth(power.index).click();
    await waitFor(id => window.__comradeWorld.game.players[window.__comradeWorld.session.slot].queues.structure.items[0] === id, power.id, label === 'before' ? 4000 : 15000);
    await page.waitForTimeout(1200);
    return `queued ${power.id}`;
  });
  await step('ready', async () => {
    await waitFor(() => window.__comradeWorld.game.players[window.__comradeWorld.session.slot].queues.structure.ready, null, label === 'before' ? 3000 : 90000);
    await page.waitForTimeout(500);
  });
  const yard = await ev(() => {
    if (!window.__comradeWorld) return null;
    const { game, session } = window.__comradeWorld;
    const y = [...game.entities.values()].find(e => e.owner === session.slot && e.kind === 'structure' && e.hp > 0);
    return y ? { x: y.x, y: y.y, cx: y.cx, cy: y.cy, w: y.w, h: y.h } : null;
  });
  await step('place-invalid', async () => {
    if (power) await page.locator('.build-list button').nth(power.index).click();
    if (!yard) throw new Error('no structure');
    const p = await canvasPoint(yard.x, yard.y);
    await page.mouse.move(p.x, p.y); await page.waitForTimeout(500);
    return 'hovering on the construction yard (occupied)';
  });
  await step('place-valid', async () => {
    if (!yard || !power) throw new Error('nothing to place');
    const cell = await ev(([yd, id]) => {
      const { game, session, renderer } = window.__comradeWorld; const me = game.players[session.slot];
      const def = game.pack.structures[id];
      const c = document.querySelector('.battle-canvas').getBoundingClientRect();
      for (let r = 1; r < 9; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const x = yd.cx + dx, y = yd.cy + dy;
        const ok = typeof game.placeBlock === 'function' ? game.placeBlock(me, id, x, y) === null : game.canPlace(me, id, x, y);
        if (!ok) continue;
        const s = renderer.toScreen((x + def.w / 2) * 256, (y + def.h / 2) * 256);
        if (s.x > 40 && s.y > 40 && s.x < c.width - 40 && s.y < c.height - 40) return { x: x + ((def.w - 1) >> 1), y: y + ((def.h - 1) >> 1), w: def.w, h: def.h };
      }
      return null;
    }, [yard, power.id]);
    if (!cell) throw new Error('no valid cell on screen');
    const p = await canvasPoint((cell.x + 0.5) * 256, (cell.y + 0.5) * 256);
    await page.mouse.move(p.x, p.y); await page.waitForTimeout(500);
    return `valid cell ${cell.x},${cell.y}`;
  });
  await step('placed', async () => {
    await page.mouse.down(); await page.mouse.up();
    await waitFor(() => { const { game, session } = window.__comradeWorld; return [...game.entities.values()].filter(e => e.owner === session.slot && e.kind === 'structure' && e.hp > 0).length >= 2; }, null, label === 'before' ? 3000 : 15000);
    await page.waitForTimeout(1500);
  });
  await step('zoom-unit', async () => {
    const u = await ev(() => {
      const { game, session } = window.__comradeWorld;
      const e = [...game.entities.values()].find(x => x.owner === session.slot && x.kind === 'unit' && x.hp > 0 && !game.pack.units[x.type]?.deploysTo);
      return e ? { x: e.x, y: e.y, id: e.id } : null;
    });
    if (!u) throw new Error('no unit');
    let p = await canvasPoint(u.x, u.y);
    await page.mouse.click(p.x, p.y);
    for (let i = 0; i < 8; i++) { p = await canvasPoint(u.x, u.y); await page.mouse.move(p.x, p.y); await page.mouse.wheel(0, -240); await page.waitForTimeout(120); }
    await page.waitForTimeout(800);
    const still = await ev(id => window.__comradeWorld.renderer.selected.has(id), u.id);
    return `selection kept under zoom: ${still}`;
  });
  await step('panels-open', async () => {
    await page.keyboard.press('Escape');
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 240);
    const players = page.locator('.notify-bell[title="Players & barter"]');
    await players.click(); await page.waitForTimeout(800);
  });
  await step('chat', async () => {
    await page.locator('.chat-input input').fill('Holding the ford — need a hand at the crossing?');
    await page.waitForTimeout(300);
    const wpx = await page.locator('.chat-input input').evaluate(el => el.getBoundingClientRect().width);
    return `chat input width ${Math.round(wpx)}px`;
  });
  const frame = await ev(() => new Promise(res => {
    const t = []; let last = performance.now(); let k = 0;
    const tick = now => { t.push(now - last); last = now; if (++k < 120) requestAnimationFrame(tick); else { t.sort((a, b) => a - b); res({ median: +t[60].toFixed(1), p95: +t[113].toFixed(1) }); } };
    requestAnimationFrame(tick);
  })).catch(() => null);
  report.push({ tag, frameMs: frame, errors: errors.slice(0, 5), steps });
  console.log(tag, JSON.stringify(frame), steps.filter(s => s.note.startsWith('FAILED')).map(s => `${s.step}: ${s.note}`).join(' | ') || 'all steps ok');
  await ctx.close();
}
fs.writeFileSync(path.join(outDir, `${label}-report.json`), JSON.stringify(report, null, 2));
await browser.close();
