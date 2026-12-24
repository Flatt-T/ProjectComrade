import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STYLES } from '../../../../packages/contracts/src/index';
import { EXTRA_SITEMAP_PATHS, KB_REDIRECTS, PAGES, pageByPath } from './catalog';
import { esc } from './escape';
import { emblemFor, emblemSvg } from '../emblems';
import {
  countrySectionsHtml, creditsHtml, fidelityHtml, mapsHtml, packById, PACKS, sideRoster,
  structuresHtml, superweaponsHtml, unitsHtml, upgradesHtml, type SideFilter,
} from './fromPacks';
import { renderDocument, renderRedirect, robotsTxt, sitemapXml, type RenderedPage } from './html';
import {
  CLASSIC_CNC, CLASSIC_RA, CONTROLS, GAME_OVERVIEWS, HOW_TO_PLAY, INDEX_INTRO, PERSISTENT_WORLD, SIDE_INTRO, h2, p,
} from './prose';

const here = dirname(fileURLToPath(import.meta.url));
const tdClassicMaps = JSON.parse(readFileSync(resolve(here, '../../../../packs/td/comrade/maps.json'), 'utf8')) as { name: string; description: string }[];
const raClassicMaps = JSON.parse(readFileSync(resolve(here, '../../../../packs/ra1/comrade/maps.json'), 'utf8')) as { name: string; description: string }[];

export const SIDE_PAGES: { path: string; filter: SideFilter }[] = [
  { path: '/kb/dawnline/meridian-accord', filter: { packId: 'td', factionId: 'gdi', displayName: 'Meridian Accord' } },
  { path: '/kb/dawnline/ashen-covenant', filter: { packId: 'td', factionId: 'nod', displayName: 'Ashen Covenant' } },
  { path: '/kb/paradox-first-front/lantern-concord', filter: { packId: 'ra1', factionId: 'allies', displayName: 'Lantern Concord' } },
  { path: '/kb/paradox-first-front/iron-steppe-union', filter: { packId: 'ra1', factionId: 'soviet', displayName: 'Iron Steppe Union' } },
  { path: '/kb/sandreach/valdris', filter: { packId: 'dune', factionId: 'atreides', displayName: 'Valdris' } },
  { path: '/kb/sandreach/grael', filter: { packId: 'dune', factionId: 'harkonnen', displayName: 'Grael' } },
  { path: '/kb/sandreach/sylk', filter: { packId: 'dune', factionId: 'ordos', displayName: 'Sylk' } },
  { path: '/kb/paradox-second-front/lantern-concord', filter: { packId: 'ra2', side: 'allies', displayName: 'Lantern Concord' } },
  { path: '/kb/paradox-second-front/iron-steppe-union', filter: { packId: 'ra2', side: 'soviets', displayName: 'Iron Steppe Union' } },
];

function meta(path: string) {
  const found = pageByPath(path);
  if (!found) throw new Error(`Unknown page ${path}`);
  return found;
}

function sideLinks(paths: { href: string; name: string }[]): string {
  return `<ul>${paths.map(s => `<li><a href="${esc(s.href)}">${esc(s.name)}</a></li>`).join('')}</ul>`;
}

function classicMaps(maps: { name: string; description: string }[]): string {
  return `<ul>${maps.map(m => `<li><p><b>${esc(m.name)}</b> — ${esc(m.description)}</p></li>`).join('')}</ul>`;
}

const STYLE_HREF: Record<string, string> = {
  'td-classic': '/kb/classic-cnc',
  ra1: '/kb/classic-red-alert',
  'td-fusion': '/kb/dawnline',
  'ra1-fusion': '/kb/paradox-first-front',
  dune2k: '/kb/sandreach',
  ra2: '/kb/paradox-second-front',
  'fusion-leviathan': '/kb/leviathan-isles',
};

function gameListHtml(): { html: string; items: { name: string; path: string }[] } {
  const items = STYLES.map(style => ({ name: style.name, path: STYLE_HREF[style.id] ?? '/kb' }));
  const rows = STYLES.map(style => {
    const href = STYLE_HREF[style.id] ?? '/kb';
    const mp = style.lockstep
      ? 'Synchronized lockstep with optional AI.'
      : 'Lobby presence. Each commander fights the built-in enemy.';
    return `<h2><a href="${esc(href)}">${esc(style.name)}</a></h2><p>${esc(style.blurb)}</p><p>${esc(mp)}</p>`;
  }).join('\n');
  return { html: rows, items };
}

function sidePage(path: string, filter: SideFilter): RenderedPage {
  const pack = packById(filter.packId);
  const intro = SIDE_INTRO[path] ?? '';
  const countries = filter.side ? countrySectionsHtml(pack, filter.side) : '';
  const faction = filter.factionId ? pack.factions.find(f => f.id === filter.factionId) : pack.factions.find(f => f.side === filter.side);
  const emblem = emblemFor(pack.id, filter.side ?? faction?.side);
  const badge = emblem
    ? `<p class="kb-badge" style="color:${esc(faction?.color ?? '#d5bc68')}">${emblemSvg(emblem, 40)} <b>${esc(filter.displayName)}</b> · ${esc(pack.name)}</p>`
    : '';
  const body = [
    badge,
    intro,
    fidelityHtml(pack),
    h2('Upgrade progression'),
    upgradesHtml(pack, filter),
    h2('Superweapons'),
    superweaponsHtml(pack, filter),
    h2('Units'),
    unitsHtml(pack, filter),
    h2('Buildings'),
    structuresHtml(pack, filter),
    countries,
    `<p><a href="/kb/units">All units</a> · <a href="/kb/upgrades">All upgrades</a> · <a href="/kb/controls">Controls</a></p>`,
  ].join('\n');
  return { meta: meta(path), body };
}

function fusionOverview(path: string, packId: string, sides: { href: string; name: string }[]): RenderedPage {
  const pack = packById(packId);
  const body = [
    GAME_OVERVIEWS[path] ?? '',
    creditsHtml(pack),
    fidelityHtml(pack),
    h2('Sides'),
    sideLinks(sides),
    h2('Battlefields'),
    mapsHtml(pack),
    `<p><a href="/kb/how-to-play">How to play</a> · <a href="/kb/controls">Controls</a></p>`,
  ].join('\n');
  return { meta: meta(path), body, itemList: sides.map(s => ({ name: s.name, path: s.href })) };
}

export function buildPages(): RenderedPage[] {
  const games = gameListHtml();
  const pages: RenderedPage[] = [
    {
      meta: meta('/kb'),
      body: [
        INDEX_INTRO,
        h2('In this guide'),
        sideLinks(PAGES.filter(p => p.path !== '/kb').map(p => ({ href: p.path, name: p.navLabel }))),
      ].join('\n'),
      itemList: PAGES.filter(p => p.path !== '/kb').map(p => ({ name: p.title, path: p.path })),
    },
    { meta: meta('/kb/how-to-play'), body: HOW_TO_PLAY + `<p><a href="/kb/games">Games</a> · <a href="/kb/controls">Controls</a></p>` },
    { meta: meta('/kb/games'), body: games.html, itemList: games.items },
    { meta: meta('/kb/controls'), body: CONTROLS },
    { meta: meta('/kb/persistent-world'), body: PERSISTENT_WORLD + `<p><a href="/kb/controls">Controls</a> · <a href="/kb/how-to-play">How to play</a></p>` },
    {
      meta: meta('/kb/classic-cnc'),
      body: CLASSIC_CNC + classicMaps(tdClassicMaps)
        + p('For lockstep multiplayer on the same ground, play Dawnline: its two-player battlefields match these cell for cell.')
        + `<p><a href="/kb/dawnline">Dawnline</a> · <a href="/kb/dawnline/meridian-accord">Meridian Accord</a> · <a href="/kb/dawnline/ashen-covenant">Ashen Covenant</a></p>`,
    },
    {
      meta: meta('/kb/classic-red-alert'),
      body: CLASSIC_RA + classicMaps(raClassicMaps)
        + p('For lockstep multiplayer with navies and superweapons, play Paradox: First Front.')
        + `<p><a href="/kb/paradox-first-front">Paradox: First Front</a> · <a href="/kb/paradox-first-front/lantern-concord">Lantern Concord</a> · <a href="/kb/paradox-first-front/iron-steppe-union">Iron Steppe Union</a></p>`,
    },
    fusionOverview('/kb/dawnline', 'td', [
      { href: '/kb/dawnline/meridian-accord', name: 'Meridian Accord' },
      { href: '/kb/dawnline/ashen-covenant', name: 'Ashen Covenant' },
    ]),
    fusionOverview('/kb/paradox-first-front', 'ra1', [
      { href: '/kb/paradox-first-front/lantern-concord', name: 'Lantern Concord' },
      { href: '/kb/paradox-first-front/iron-steppe-union', name: 'Iron Steppe Union' },
    ]),
    fusionOverview('/kb/sandreach', 'dune', [
      { href: '/kb/sandreach/valdris', name: 'House Valdris' },
      { href: '/kb/sandreach/grael', name: 'House Grael' },
      { href: '/kb/sandreach/sylk', name: 'House Sylk' },
    ]),
    fusionOverview('/kb/paradox-second-front', 'ra2', [
      { href: '/kb/paradox-second-front/lantern-concord', name: 'Lantern Concord' },
      { href: '/kb/paradox-second-front/iron-steppe-union', name: 'Iron Steppe Union' },
    ]),
    {
      meta: meta('/kb/leviathan-isles'),
      body: [
        GAME_OVERVIEWS['/kb/leviathan-isles'],
        creditsHtml(packById('leviathan')),
        fidelityHtml(packById('leviathan')),
        h2('Battlefields'),
        mapsHtml(packById('leviathan')),
        h2('Armies'),
        p('Nations and units are the Paradox: Second Front roster. Use those side guides for upgrades and units.'),
        sideLinks([
          { href: '/kb/paradox-second-front/lantern-concord', name: 'Lantern Concord (Second Front)' },
          { href: '/kb/paradox-second-front/iron-steppe-union', name: 'Iron Steppe Union (Second Front)' },
        ]),
      ].join('\n'),
    },
    ...SIDE_PAGES.map(s => sidePage(s.path, s.filter)),
    upgradesIndex(),
    unitsIndex(),
  ];
  const expected = new Set(PAGES.map(p => p.path));
  const got = new Set(pages.map(p => p.meta.path));
  for (const path of expected) if (!got.has(path)) throw new Error(`Missing page ${path}`);
  if (pages.length !== PAGES.length) throw new Error('Page count mismatch');
  return pages;
}

function upgradesIndex(): RenderedPage {
  const sections = SIDE_PAGES.map(({ path, filter }) => {
    const pack = packById(filter.packId);
    return `<h2><a href="${esc(path)}">${esc(filter.displayName)}</a> · ${esc(pack.name)}</h2>${upgradesHtml(pack, filter)}`;
  }).join('\n');
  return {
    meta: meta('/kb/upgrades'),
    body: p('Every Fusion building upgrade, grouped by side. Open a side page for the units each upgrade unlocks.') + sections,
    itemList: SIDE_PAGES.map(s => ({ name: s.filter.displayName, path: s.path })),
  };
}

function unitsIndex(): RenderedPage {
  const parts = [p('Every Fusion Engine unit, grouped by game and side. Classic C&C and Classic Red Alert use the original engines and are not listed here.')];
  const items: { name: string; path: string }[] = [];
  for (const { path, filter } of SIDE_PAGES) {
    const pack = packById(filter.packId);
    const { units } = sideRoster(filter);
    parts.push(`<h2><a href="${esc(path)}">${esc(filter.displayName)}</a> · ${esc(pack.name)}</h2>`);
    parts.push('<ul>');
    for (const unit of units.slice().sort((a, b) => a.name.localeCompare(b.name))) {
      parts.push(`<li><a href="${esc(path)}#${esc(unit.id)}">${esc(unit.name)}</a> — ${unit.cost} credits</li>`);
    }
    parts.push('</ul>');
    items.push({ name: `${filter.displayName} units`, path });
  }
  return { meta: meta('/kb/units'), body: parts.join('\n'), itemList: items };
}

export function fileForPath(path: string): string {
  if (path === '/kb') return 'kb/index.html';
  return `${path.replace(/^\//, '')}.html`;
}

export function sitemapPaths(): string[] {
  return [...PAGES.map(p => p.path), ...EXTRA_SITEMAP_PATHS];
}

export function renderedDocuments(): { file: string; html: string }[] {
  return [
    ...buildPages().map(page => ({ file: fileForPath(page.meta.path), html: renderDocument(page) })),
    // Old guide URLs point at their renamed pages.
    ...Object.entries(KB_REDIRECTS).map(([from, to]) => ({ file: fileForPath(from), html: renderRedirect(to) })),
  ];
}

export { robotsTxt, sitemapXml, PACKS, sideRoster };
