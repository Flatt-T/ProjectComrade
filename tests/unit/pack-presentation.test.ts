// Original era presentation (THU-2644 / THU-2662, owner decision 24 December 2026).
//
// The td, ra1, ra2 and dune packs (and the universal world built from them) were
// renamed to original Dawnline, Paradox and Sandreach names. The rename must be
// presentation-only: internal ids and every rule stay byte-identical, regions
// pinned to the old pack digests keep running, and no title-derived name is
// left anywhere a player can read it.
import { describe, expect, it } from 'vitest';
import { PERSISTENT_RULES_V1, STYLES } from '../../packages/contracts/src/index.js';
import { PACKS, composeWorldPack, mashupCatalogue } from '../../packages/fusion/src/index.js';
import {
  PRESENTATION_EQUIVALENT_PACK_DIGESTS, PRESENTATION_KEYS, acceptedContentFingerprints, packRulesDigest, regionFingerprints,
} from '../../apps/service/src/mmo/fingerprints.js';
import type { RegionSimSpec } from '../../apps/service/src/mmo/runner.js';
import { buildPages } from '../../apps/web/src/kb/pages';
import { renderDocument } from '../../apps/web/src/kb/html';
import { emblemFor } from '../../apps/web/src/emblems';

/**
 * Presentation-free digests, identical at beta 7cf1f33 (before the rename) and
 * after it: the evidence that every PRESENTATION_EQUIVALENT_PACK_DIGESTS entry
 * for these packs differs only in display text. A change to real pack data
 * fails here and needs a migration, not an equivalence entry.
 */
const RULES_PIN: Record<string, string> = {
  td: '3ba91d56646731529c249051a1734d4635ba5c9ae5505666ac4322a98589d12f',
  ra1: 'bd494bbd33b26d56270314beb295e22ccebae25715c2b3de7bbab44c2cbbf02a',
  ra2: '7df068c4f01ebd0b2c4091db49da84f44d0ce45ff1f0339a17b99dbb7ac7f80f',
  dune: 'a87b8c29057d8c069f752f5df4c68964cf3b0f90962b197c0736de38355d5914',
  conquer: 'd73f3ab73ea1a460a01b131e243f554339423a0671ab0a88496525d96a02d60b',
  'mashup-world': '29c04acac30abd353ac9f24bc6a04d16041a060651a8f6306974468096eefe2e',
};

describe('presentation-only pack renames', () => {
  it('leaves every rule of the renamed packs byte-identical', () => {
    for (const [id, rules] of Object.entries(RULES_PIN)) expect(packRulesDigest(id), id).toBe(rules);
  });

  it('records the pre-rename digest of every renamed persistent pack', () => {
    for (const id of ['td', 'ra1', 'ra2', 'dune', 'mashup-world']) {
      expect(PRESENTATION_EQUIVALENT_PACK_DIGESTS[id]?.length, id).toBeGreaterThan(0);
    }
  });

  it('accepts regions and checkpoints stamped before the rename', () => {
    for (const id of ['td', 'mashup-world']) {
      const spec: RegionSimSpec = { packId: id, mapId: id === 'td' ? 'td-tiberium-gardens' : 'worldgen', seed: 9, players: [] };
      const accepted = acceptedContentFingerprints(spec, PERSISTENT_RULES_V1);
      for (const { digest } of PRESENTATION_EQUIVALENT_PACK_DIGESTS[id]) {
        expect(accepted.has(regionFingerprints(spec, PERSISTENT_RULES_V1, digest).content), `${id} ${digest.slice(0, 12)}`).toBe(true);
      }
    }
  });

  it('only strips display text', () => {
    expect([...PRESENTATION_KEYS].sort()).toEqual(['blurb', 'description', 'fidelityNote', 'name']);
  });
});

// Words that would name a published game, its sides, people, places or signature
// hardware. Generic military terms (Engineer, Harvester, Light Tank) are fine.
const BANNED = [
  'Tiberi', 'GDI', 'Nod', 'Kane', 'Orca', 'Mammoth', 'Obelisk', 'Hum-vee', 'Apache',
  'Red Alert', 'Allied', 'Allies', 'Soviet', 'Tanya', 'Chrono', 'Iron Curtain', 'Tesla', 'Prism', 'Kirov',
  'Yuri', 'Rhino', 'Grizzly', 'Apocalypse', 'Desolator', 'Crazy Ivan', 'Navy SEAL', 'Rocketeer', 'G.I.',
  'Black Eagle', 'Night Hawk', 'Harrier', 'Typhoon', 'Sea Scorpion', 'Giant Squid', 'Patriot', 'Longbow',
  'Hind', 'MiG', 'Badger', 'Chinook', 'V2', 'V3', 'Airforce Command',
  'America', 'Russia', 'Korea', 'Libya', 'France', 'Iraq', 'Germany', 'Cuba', 'Britain',
  'Dune', 'Arrakis', 'Atreides', 'Harkonnen', 'Ordos', 'Sardaukar', 'Fremen', 'Sietch', 'Carthag',
  'Shield Wall', 'Thumper', 'Devastator', 'Deviator', 'Carryall', 'Ornithopter', 'Windtrap', 'CHOAM',
  'Death Hand', 'IX ', 'Spice', 'spice', 'sandworm', 'Sandworm',
];
// "Dunes" is the terrain (sand dunes), not the title.
const banned = (text: string) => BANNED.filter(w => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!s\\b)`).test(text));

function displayStrings(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) displayStrings(v, out);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (PRESENTATION_KEYS.has(k) || k === 'label' || k === 'packName' || k === 'full') {
        if (typeof v === 'string') out.push(v);
      } else displayStrings(v, out);
    }
  }
  return out;
}

describe('original player-facing names', () => {
  const fusionPacks = ['td', 'ra1', 'ra2', 'dune', 'leviathan'];

  it('names nothing after a published game in the renamed packs', () => {
    for (const id of fusionPacks) {
      for (const text of displayStrings(PACKS[id])) expect(banned(text), `${id}: ${text}`).toEqual([]);
    }
    const world = composeWorldPack();
    for (const text of displayStrings(world.pack)) expect(banned(text), `mashup-world: ${text}`).toEqual([]);
    for (const text of displayStrings(world.choices)) expect(banned(text), `world choice: ${text}`).toEqual([]);
    // Starfront Conquer and the other fusions are reviewed on their own; this
    // checks every mashup choice and battlefield the renamed packs contribute.
    const catalogue = mashupCatalogue();
    const mine = (packId: string) => fusionPacks.includes(packId);
    const choices = Object.values(catalogue.choices).flat().filter(c => mine(c.packId));
    for (const text of displayStrings(choices)) expect(banned(text), `mashup choice: ${text}`).toEqual([]);
    for (const text of displayStrings(catalogue.maps.filter(m => mine(m.packId)))) expect(banned(text), `mashup map: ${text}`).toEqual([]);
  });

  it('names nothing after a published game in the Fusion lobby styles', () => {
    for (const style of STYLES.filter(s => s.engine === 'fusion')) {
      for (const text of [style.name, style.blurb, ...style.factions.flatMap(f => [f.name, f.full, f.blurb])]) {
        expect(banned(text), `${style.id}: ${text}`).toEqual([]);
      }
    }
  });

  it('keeps title names out of every Fusion guide page', () => {
    for (const page of buildPages()) {
      if (page.meta.group === 'Classic' || page.meta.path.startsWith('/kb/classic')) continue;
      // The shared footer and the classic cross-links name the Classic styles on purpose.
      // The whole document, so the shared header, navigation and footer are checked too.
      const text = renderDocument(page).replace(/<script[\s\S]*?<\/script>/g, '')
        .replace(/Classic C&(amp;)?C|Classic Red Alert|classic-red-alert|classic-cnc/g, '')
        // The disclaimer names the rights holders on purpose.
        .replace(/<p class="kb-note">[\s\S]*?<\/p>/g, '');
      // The games list quotes each Classic style's own blurb.
      if (page.meta.path === '/kb/games') continue;
      expect(banned(text), page.meta.path).toEqual([]);
    }
  });

  it('gives every renamed faction an original emblem', () => {
    for (const id of ['td', 'ra1', 'ra2', 'dune']) {
      for (const f of PACKS[id].factions) expect(emblemFor(id, f.side), `${id}:${f.id}`).toBeTruthy();
    }
  });
});
