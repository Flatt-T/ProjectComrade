// PW37 evidence: before/after contact sheets for every runtime unit id in the
// composed universal persistent-world pack. Each page shows the same units on
// both teams, labelled with name, archetype and id, drawn by the original 2D
// renderer ("before") and by the 3D renderer ("after").
//   node tools/pw37-contact-sheets.mjs http://localhost:3011 <outDir> [perPage]
// Needs the web dev server (apps/web: vite) - f3d.html is a dev-only page.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const [base, outDir, perArg] = process.argv.slice(2);
if (!base || !outDir) { console.error('usage: pw37-contact-sheets.mjs <baseUrl> <outDir> [perPage]'); process.exit(2); }
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) { console.error('local dev server only'); process.exit(2); }
const per = Number(perArg ?? 15);
fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ headless: true, ...(process.env.COMRADE_BROWSER_CHANNEL ? { channel: process.env.COMRADE_BROWSER_CHANNEL } : {}) });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
const errors = [];
page.on('pageerror', e => errors.push(String(e.message ?? e)));

const open = async (n, r) => {
  await page.goto(`${base}/f3d.html?sheet=${n}&per=${per}${r === '2d' ? '&r=2d' : ''}`);
  await page.waitForFunction(() => window.__sheetReady === true, null, { timeout: 60000 });
  await page.waitForTimeout(400);
  return page.evaluate(() => window.__sheet);
};

const first = await open(0, '3d');
const rows = [];
for (let n = 0; n < first.pages; n++) {
  for (const r of ['2d', '3d']) {
    const info = await open(n, r);
    const file = `pw37-sheet-${String(n).padStart(2, '0')}-${r === '2d' ? 'before-2d' : 'after-3d'}.png`;
    await page.screenshot({ path: path.join(outDir, file) });
    const missing = info.ids.filter(id => !info.placed.includes(id));
    rows.push({ page: n, renderer: r, file, ids: info.ids, missing });
    console.log(`page ${n} ${r}: ${info.ids.length} ids${missing.length ? `, NOT PLACED: ${missing.join(', ')}` : ''}`);
  }
}
const covered = new Set(rows.flatMap(r => r.ids.filter(id => !r.missing.includes(id))));
const manifest = { total: first.total, perPage: per, pages: first.pages, covered: covered.size, rows, pageErrors: errors };
fs.writeFileSync(path.join(outDir, 'pw37-contact-sheets.json'), JSON.stringify(manifest, null, 2));
const html = ['<!doctype html><meta charset="utf-8"><title>PW37 unit contact sheets</title>',
  '<style>body{background:#111;color:#ddd;font:13px system-ui;margin:16px}img{width:100%;display:block}td{vertical-align:top;width:50%}h2{margin:24px 0 6px}</style>',
  `<h1>PW37 contact sheets: ${covered.size}/${first.total} runtime unit ids, before (2D) and after (3D)</h1>`];
for (let n = 0; n < first.pages; n++) {
  const [b, a] = ['2d', '3d'].map(r => rows.find(x => x.page === n && x.renderer === r));
  html.push(`<h2>Page ${n + 1} of ${first.pages}</h2><p>${a.ids.join(' · ')}</p><table><tr><td>Before (2D)<img src="${b.file}"></td><td>After (3D)<img src="${a.file}"></td></tr></table>`);
}
fs.writeFileSync(path.join(outDir, 'index.html'), html.join('\n'));
console.log(`covered ${covered.size}/${first.total}; page errors ${errors.length}`);
await browser.close();
