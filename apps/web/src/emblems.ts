// Original faction emblems for the Fusion era styles (THU-2644, ART-019).
//
// Each doctrine has its own simple geometric mark, designed for Project Comrade
// on 24 December 2026: nothing here is traced from or modelled on a published
// game's insignia. Emblems are presentation only. They are keyed by the pack's
// internal side ids, which never change, and drawn in the faction's own colour.

/** One emblem: SVG child markup on a 32×32 grid, stroked and filled with currentColor. */
interface Emblem { title: string; svg: string }

const EMBLEMS: Record<string, Emblem> = {
  // Dawnline · Meridian Accord: a shield crossed by a meridian band.
  'td:gdi': { title: 'Meridian Accord', svg: '<path d="M16 3 27 7v8c0 7-5 12-11 14C10 27 5 22 5 15V7z" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M6 14h20" stroke="currentColor" stroke-width="3"/><circle cx="16" cy="14" r="3.2" fill="currentColor"/>' },
  // Dawnline · Ashen Covenant: an ember rising from a bar of ash.
  'td:nod': { title: 'Ashen Covenant', svg: '<path d="M16 4c5 6 7 9 7 13a7 7 0 0 1-14 0c0-3 2-5 3-7 1 3 2 4 4 4-1-3-1-6 0-10z" fill="currentColor"/><path d="M6 27h20" stroke="currentColor" stroke-width="2.6"/>' },
  // Paradox · Lantern Concord: a lantern with a hanging ring and four rays.
  'ra1:allies': { title: 'Lantern Concord', svg: '<circle cx="16" cy="6" r="2.4" fill="none" stroke="currentColor" stroke-width="2"/><rect x="11" y="9" width="10" height="15" rx="3" fill="none" stroke="currentColor" stroke-width="2.4"/><circle cx="16" cy="16.5" r="2.6" fill="currentColor"/><path d="M5 16.5h3M24 16.5h3M7 9l2.2 2.2M25 9l-2.2 2.2" stroke="currentColor" stroke-width="2"/><path d="M12 27h8" stroke="currentColor" stroke-width="2.4"/>' },
  // Paradox · Iron Steppe Union: a double chevron over the steppe horizon.
  'ra1:soviet': { title: 'Iron Steppe Union', svg: '<path d="M6 15 16 6l10 9M9 21l7-6 7 6" fill="none" stroke="currentColor" stroke-width="3" stroke-linejoin="round"/><path d="M4 27h24" stroke="currentColor" stroke-width="3"/>' },
  // Sandreach · House Valdris: a crescent dune under a guiding star.
  'dune:atreides': { title: 'House Valdris', svg: '<path d="M4 25c5-8 19-8 24 0-6-3-18-3-24 0z" fill="currentColor"/><path d="M16 5l1.8 4.4 4.7.3-3.6 3 1.2 4.6L16 14.8l-4.1 2.5 1.2-4.6-3.6-3 4.7-.3z" fill="currentColor"/>' },
  // Sandreach · House Grael: a broad hammer head on a short haft.
  'dune:harkonnen': { title: 'House Grael', svg: '<rect x="5" y="6" width="22" height="9" rx="1.5" fill="currentColor"/><rect x="14" y="15" width="4" height="12" fill="currentColor"/><path d="M10 27h12" stroke="currentColor" stroke-width="2.6"/>' },
  // Sandreach · House Sylk: two interlocking diamonds.
  'dune:ordos': { title: 'House Sylk', svg: '<path d="M12 6l7 10-7 10-7-10z" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/><path d="M20 6l7 10-7 10-7-10z" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/>' },
};

// Second Front shares the First Front doctrine marks; its nations wear their side's.
EMBLEMS['ra2:allies'] = EMBLEMS['ra1:allies'];
EMBLEMS['ra2:soviets'] = EMBLEMS['ra1:soviet'];
EMBLEMS['leviathan:allies'] = EMBLEMS['ra1:allies'];
EMBLEMS['leviathan:soviets'] = EMBLEMS['ra1:soviet'];

/** The emblem for a pack's side (internal ids), or undefined for packs without one. */
export function emblemFor(packId: string | undefined, side: string | undefined): Emblem | undefined {
  if (!packId || !side) return undefined;
  return EMBLEMS[`${packId}:${side}`];
}

/** Inline SVG markup for an emblem; decorative, so hidden from assistive technology. */
export function emblemSvg(emblem: Emblem, size = 28): string {
  return `<svg class="faction-emblem" width="${size}" height="${size}" viewBox="0 0 32 32" aria-hidden="true" focusable="false">${emblem.svg}</svg>`;
}

/** Every emblem key, for tests and the guide. */
export const EMBLEM_KEYS = Object.keys(EMBLEMS);
