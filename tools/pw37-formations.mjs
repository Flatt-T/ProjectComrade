// PW37 evidence: unit formations and mixed combat in a live persistent region,
// in real browsers against a local service. Two guests settle with different
// loadouts (mixed packs), their newcomer hour is fast-forwarded in the *local*
// test database, then each army forms up and the two meet. Shots at normal and
// close zoom from both sides show silhouettes, team colours (friend/foe) and
// selection/health cues on the real renderer.
//
//   node tools/pw37-formations.mjs <localBaseUrl> <outDir>
// Env: PW38_PG_CONTAINER (default comrade-pw38-pg), PW38_PG_DB (comrade_mmo_pw38). Never beta.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [base = 'http://localhost:3011', outDir = 'build/evidence/pw37-formations'] = process.argv.slice(2);
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) throw new Error('local service only');
const PG = process.env.PW38_PG_CONTAINER ?? 'comrade-pw38-pg';
const PG_DB = process.env.PW38_PG_DB ?? 'comrade_mmo_pw38';
fs.mkdirSync(outDir, { recursive: true });
const psql = sql => execFileSync('docker', ['exec', PG, 'psql', '-U', 'postgres', '-d', PG_DB, '-tAc', sql], { encoding: 'utf8' }).trim();
const browser = await chromium.launch({ headless: true, ...(process.env.COMRADE_BROWSER_CHANNEL ? { channel: process.env.COMRADE_BROWSER_CHANNEL } : {}) });
const errors = [];
const shots = [];
let n = 0;

async function player(label, pick) {
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(60_000);
  page.on('pageerror', e => errors.push(`${label}: ${e}`));
  const ev = page.evaluate.bind(page);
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
  const chosen = [];
  for (let i = 0; i < await selects.count(); i++) {
    const values = await selects.nth(i).evaluate(s => [...s.options].filter(o => o.value && !o.disabled).map(o => [o.value, o.textContent]));
    if (!values.length) continue;
    const [v, t] = values[pick(values.length, i)];
    await selects.nth(i).selectOption(v);
    chosen.push(t.trim());
  }
  await page.getByRole('button', { name: 'Settle' }).click();
  await page.locator('.settle-overlay').waitFor({ state: 'detached', timeout: 60000 });
  await page.waitForFunction(() => window.__comradeWorld?.game?.players?.[window.__comradeWorld.session.slot]?.credits > 0, null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  const army = () => ev(() => {
    const { game, session } = window.__comradeWorld;
    return [...game.entities.values()].filter(e => e.owner === session.slot && e.kind === 'unit' && e.hp > 0 && !game.pack.units[e.type]?.deploysTo && !game.pack.units[e.type]?.harvester)
      .map(e => ({ id: e.id, type: e.type, name: game.pack.units[e.type]?.name, x: e.x, y: e.y }));
  });
  const shot = async (name, note) => {
    n++;
    const file = `pw37-formations-${String(n).padStart(2, '0')}-${label}-${name}.png`;
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: path.join(outDir, file) });
    shots.push({ player: label, step: name, note, file });
    console.log(`${label} ${name}: ${note}`);
  };
  /** Frame the given units: centre on them, select them, then zoom (normal, or close to ground). */
  const frame = async (ids, zoom) => {
    await ev(([ids, zoom]) => {
      const { game, renderer } = window.__comradeWorld;
      const es = ids.map(id => game.entities.get(id)).filter(Boolean);
      if (!es.length) return;
      const cx = es.reduce((t, e) => t + e.x, 0) / es.length / 256, cy = es.reduce((t, e) => t + e.y, 0) / es.length / 256;
      renderer.selected = new Set(es.map(e => e.id));
      // "normal" is the zoom the world opened at; "close" is the renderer's ground-level limit.
      window.__normalZoom ??= renderer.camera.zoom;
      renderer.camera.zoom = zoom === 'close' ? (renderer.maxZoom ?? window.__normalZoom * 2.5) : window.__normalZoom;
      renderer.clampCamera?.();
      renderer.centerOn(Math.floor(cx), Math.floor(cy));
    }, [ids, zoom]);
    const b = await page.locator('.battle-canvas').boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.waitForTimeout(1500);
  };
  const me = await ev(() => { const { game, session } = window.__comradeWorld; return { slot: session.slot, pid: game.players[session.slot].pid }; });
  return { label, page, ev, army, shot, frame, dismiss, chosen, ...me };
}

const A = await player('A', () => 0);
const B = await player('B', (len, i) => Math.max(0, len - 1 - i));
console.log(`A slot ${A.slot}: ${A.chosen.join(' | ')}`);
console.log(`B slot ${B.slot}: ${B.chosen.join(' | ')}`);

// Formations, each at normal and close zoom.
for (const P of [A, B]) {
  const army = await P.army();
  const at = army[0];
  await P.ev(([ids, x, y]) => window.__comradeWorld.session.issue({ t: 'move', ids, x, y }), [army.map(u => u.id), Math.floor(at.x / 256), Math.floor(at.y / 256)]);
  await P.page.waitForTimeout(8000);
  const kinds = [...new Set(army.map(u => u.name))].join(', ');
  await P.frame(army.map(u => u.id), 'normal'); await P.shot('formation-normal', `${army.length} units: ${kinds}`);
  await P.frame(army.map(u => u.id), 'close'); await P.shot('formation-close', 'close zoom on the same formation');
}

// End both newcomer hours in the local DB, then bring the armies together.
for (const P of [A, B]) psql(`update mmo.settlement set protection = jsonb_set(protection, '{onlineMs}', '3600000'::jsonb) where player_id = '${P.pid}'`);
for (const P of [A, B]) {
  await P.page.reload({ waitUntil: 'domcontentloaded' }); await P.dismiss();
  await P.page.waitForFunction(() => window.__comradeWorld?.game?.players?.[window.__comradeWorld.session.slot]?.newcomerProtected === false, null, { timeout: 90000 });
}
const [aArmy, bArmy] = [await A.army(), await B.army()];
// A holds its ground; B marches on A (the path finder stops at the nearest reachable cell).
const camp = { x: Math.floor(aArmy[0].x / 256), y: Math.floor(aArmy[0].y / 256) };
await B.ev(([ids, x, y]) => window.__comradeWorld.session.issue({ t: 'move', ids, x, y }), [bArmy.map(u => u.id), camp.x, camp.y]);
// Wait until the two forces are within weapons range of each other (or 4 minutes).
const met = await A.page.waitForFunction(([a, b]) => {
  const { game } = window.__comradeWorld;
  const ea = [...game.entities.values()].filter(e => e.owner === a && e.kind === 'unit' && e.hp > 0);
  const eb = [...game.entities.values()].filter(e => e.owner === b && e.kind === 'unit' && e.hp > 0);
  return ea.some(x => eb.some(y => Math.hypot(x.x - y.x, x.y - y.y) < 6 * 256));
}, [A.slot, B.slot], { timeout: 420000, polling: 500 }).then(() => true).catch(() => false);
await A.page.waitForTimeout(4000);
for (const P of [A, B]) {
  // Frame the fight: both sides' units within 14 cells of A's camp.
  const all = await P.ev(([a, b, cx, cy]) => [...window.__comradeWorld.game.entities.values()].filter(e => (e.owner === a || e.owner === b) && e.kind === 'unit' && e.hp > 0
    && Math.hypot(e.x / 256 - cx, e.y / 256 - cy) < 14).map(e => e.id), [A.slot, B.slot, camp.x, camp.y]);
  // Count what this player can actually see of the other side: the distance check alone can claim a meeting nobody sees.
  const seen = await P.ev(other => { const { game, session } = window.__comradeWorld; const me = game.players[session.slot];
    return [...game.entities.values()].filter(e => e.owner === other && e.kind === 'unit' && e.hp > 0 && me.visible[game.cellOf(e)]).length; }, P === A ? B.slot : A.slot);
  await P.frame(all, 'normal'); await P.shot('mixed-combat-normal', `${met ? 'forces within 6 cells' : 'forces did not close within 7 minutes'}; ${seen} enemy units in sight`);
  await P.frame(all, 'close'); await P.shot('mixed-combat-close', 'close zoom on the engagement');
}
fs.writeFileSync(path.join(outDir, 'pw37-formations.json'), JSON.stringify({ A: { slot: A.slot, loadout: A.chosen }, B: { slot: B.slot, loadout: B.chosen }, met, shots, errors }, null, 2));
console.log(`met ${met}; page errors ${errors.length}`);
await browser.close();
